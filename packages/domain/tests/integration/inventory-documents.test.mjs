/**
 * R1a S3b PR 2b — dokumen adjustment dan stock opname (FR-091, FR-092; kontrak R1a
 * `04` §4.5–§4.6, §5.7; `05` §2.3, §6; DEC-R1A-08/09/10).
 *
 *   AT-ADJ-01  Masuk + keluar satu dokumen: create → submit → approve oleh orang lain →
 *              POSTED, posting + dua jurnal (P-12, P-13) terlihat di get, event outbox.
 *   AT-ADJ-02  Maker-checker approve dan reject: pembuat → FORBIDDEN bila ada pemegang
 *              lain; satu pemegang → self_approved.
 *   AT-ADJ-03  requires_approval = false: submit langsung POSTED.
 *   AT-ADJ-04  Keluar melebihi stok saat approve → INSUFFICIENT_STOCK, tetap PENDING, tanpa
 *              movement/jurnal.
 *   AT-ADJ-05  fallbackUnitCost: tanpa inventory.cost.set → FORBIDDEN; delta negatif →
 *              VALIDATION_FAILED; submit baris masuk pool tanpa riwayat tanpa nilai →
 *              VALIDATION_FAILED; nilai dari fallback.
 *   AT-ADJ-06  Tanpa pengesahan / tanpa akuntansi / mapping hilang → ditolak, tetap PENDING.
 *   AT-ADJ-09  Nilai 0 → POSTED dengan link NO_GL_IMPACT tanpa jurnal.
 *   AT-ADJ-07  Approve paralel → satu POSTED, lainnya INVALID_STATE_TRANSITION/CONFLICT;
 *              replay key sama → hasil asal; expectedUpdatedAt basi → CONFLICT.
 *   AT-ADJ-08  Update hanya DRAFT + hanya pembuat; gudang IN_TRANSIT ditolak; company lain
 *              NOT_FOUND; tanpa permission → FORBIDDEN sebelum keberadaan dokumen.
 *   AT-CNT-01  Alur penuh: snapshot, movement sebelum dihitung, hitung (system_qty_at_count),
 *              movement sesudah dihitung, approve oleh orang lain, post: selisih =
 *              counted − system_qty_at_count, on-hand akhir = on-hand terkini + selisih.
 *   AT-CNT-02  Submit dengan baris belum dihitung → VALIDATION_FAILED; tanpa selisih →
 *              POSTED tanpa posting.
 *   AT-CNT-03  Baris lebih dan kurang → dua jurnal; post replay → hasil asal.
 *   AT-CNT-04  Scope WAREHOUSE: operator W1 membuat/mengisi opname W1, FORBIDDEN untuk W2,
 *              tidak dapat approve/post.
 *   AT-CNT-05  Kekurangan fisik pada stok yang direservasi → INSUFFICIENT_STOCK.
 *   AT-CNT-06  Maker-checker approve mencakup penghitung; koreksi tanpa recount tidak
 *              menggeser system_qty_at_count; cancel APPROVED hanya pemegang approve; baris
 *              temuan di pool tanpa riwayat wajib fallbackUnitCost saat submit.
 *   AT-CNT-07  Semua pemegang approve adalah pembuat → salah satu boleh menyetujui
 *              (self_approved); ada pemegang lain di luar pembuat → FORBIDDEN (DEC-R1A-11).
 *
 *   DATABASE_URL=... APP_DATABASE_URL=... pnpm --filter @solva/domain test:inventory:docs
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  approveAdjustment,
  approveStockCount,
  cancelStockCount,
  configurePolicyGate,
  createAdjustment,
  createStockCount,
  ensureCompanyWarehouses,
  getAdjustment,
  getStockCount,
  listAdjustments,
  listStockCounts,
  postStockCount,
  recordStockCounts,
  rejectAdjustment,
  reserve,
  runInventoryUnit,
  seedRegistry,
  startStockCount,
  STRICT_POLICY_GATE,
  submitAdjustment,
  submitStockCount,
  updateAdjustment,
} from '../../dist/index.js';
import { setAdjustmentApprovalOverrideForTests } from '../../dist/testing.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_ID = randomUUID();

const MANAGER = [
  'inventory.read@COMPANY',
  'inventory.cost.read@COMPANY',
  'inventory.cost.set@COMPANY',
  'inventory.adjustment.create@COMPANY',
  'inventory.adjustment.approve@COMPANY',
  'inventory.stockCount.create@COMPANY',
  'inventory.stockCount.submit@COMPANY',
  'inventory.stockCount.approve@COMPANY',
  'inventory.stockCount.post@COMPANY',
];
const CREATOR = [
  'inventory.read@COMPANY',
  'inventory.adjustment.create@COMPANY',
  'inventory.stockCount.create@COMPANY',
  'inventory.stockCount.submit@COMPANY',
];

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
  await assert.rejects(promise, (err) => {
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    return true;
  });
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

/** Company dengan pembuat, approver kedua, dan stok awal SKU 0 = 10 @ 100 di W1 MAIN. */
async function setup({ stock = true, approve = true, provision = true } = {}) {
  const co = await companyFixture({ approve, provision });
  co.maker = await member(co, MANAGER);
  co.checker = await member(co, MANAGER);
  if (stock) {
    const a = await createAdjustment(call(co, co.maker, MANAGER), {
      warehouseId: co.w1,
      reason: 'FOUND',
      lines: [{ skuId: co.skus[0], quantityDelta: '10', fallbackUnitCost: '100' }],
      idempotencyKey: key(),
    });
    const s = await submitAdjustment(call(co, co.maker, MANAGER), {
      adjustmentId: a.id,
      expectedUpdatedAt: a.updatedAt,
      idempotencyKey: key(),
    });
    await approveAdjustment(call(co, co.checker, MANAGER), {
      adjustmentId: s.id,
      expectedUpdatedAt: s.updatedAt,
      idempotencyKey: key(),
    });
  }
  return co;
}

async function onHand(co, sku, warehouseId = co.w1) {
  const { rows } = await admin.query(
    `SELECT coalesce(sum(quantity_on_hand), 0)::numeric AS q FROM inventory_balances
      WHERE company_id = $1 AND warehouse_id = $2 AND sku_id = $3`,
    [co.companyId, warehouseId, sku],
  );
  return Number(rows[0].q);
}

async function count(table, companyId) {
  const { rows } = await admin.query(
    `SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`,
    [companyId],
  );
  return rows[0].n;
}

/** Adjustment pembuat → submit; mengembalikan dokumen PENDING_APPROVAL. */
async function pending(co, lines, extra = {}) {
  const a = await createAdjustment(call(co, co.maker, MANAGER), {
    warehouseId: co.w1,
    reason: 'DAMAGE',
    lines,
    idempotencyKey: key(),
    ...extra,
  });
  return submitAdjustment(call(co, co.maker, MANAGER), {
    adjustmentId: a.id,
    expectedUpdatedAt: a.updatedAt,
    idempotencyKey: key(),
  });
}

/** Movement lain (adjustment langsung) untuk mensimulasikan transaksi selama opname. */
async function moveStock(co, sku, delta, locationId) {
  const p = await pending(co, [{ skuId: sku, quantityDelta: delta, locationId }]);
  return approveAdjustment(call(co, co.checker, MANAGER), {
    adjustmentId: p.id,
    expectedUpdatedAt: p.updatedAt,
    idempotencyKey: key(),
  });
}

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
  setAdjustmentApprovalOverrideForTests(null);
  await pool?.end();
  await admin?.end();
});

describe('S3b adjustment', () => {
  it('AT-ADJ-01: masuk + keluar → POSTED, dua jurnal, event', async () => {
    const co = await setup();
    const p = await pending(co, [
      { skuId: co.skus[0], quantityDelta: '-3' },
      { skuId: co.skus[1], quantityDelta: '4', fallbackUnitCost: '25', locationId: co.w1Rak },
    ]);
    assert.equal(p.status, 'PENDING_APPROVAL');
    assert.match(p.adjustmentNumber, /^ADJ-\d{4}-\d{6}$/);
    const done = await approveAdjustment(call(co, co.checker, MANAGER), {
      adjustmentId: p.id,
      expectedUpdatedAt: p.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(done.status, 'POSTED');
    assert.equal(done.selfApproved, false);
    assert.equal(done.decidedBy, co.checker);
    assert.deepEqual(
      done.journals.map((j) => j.postingPurpose),
      ['P-12', 'P-13'],
    );
    assert.ok(done.journals.every((j) => /^JU-/.test(j.journalNumber ?? '')));
    const values = Object.fromEntries(done.lines.map((l) => [l.skuId, l.valueDelta]));
    assert.equal(Number(values[co.skus[0]]), -300);
    assert.equal(Number(values[co.skus[1]]), 100);
    assert.equal(await onHand(co, co.skus[0]), 7);
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE company_id = $1 AND event_type = 'inventory.adjustment.posted'
         AND aggregate_id = $2`,
      [co.companyId, p.id],
    );
    assert.equal(rows[0].n, 1);
    const { rows: ev } = await admin.query(
      `SELECT payload FROM outbox_events WHERE company_id = $1 AND event_type = 'inventory.adjustment.posted'
         AND aggregate_id = $2`,
      [co.companyId, p.id],
    );
    const payload = ev[0].payload.payload ?? ev[0].payload;
    assert.equal(payload.postingId, done.postingId);
    assert.deepEqual(
      payload.lines.map((l) => [l.skuId, Number(l.qtyDelta), Number(l.valueDelta)]).sort(),
      [
        [co.skus[0], -3, -300],
        [co.skus[1], 4, 100],
      ].sort(),
    );
    // Tanpa inventory.cost.read: nilai disembunyikan.
    const plain = await getAdjustment(call(co, co.maker, ['inventory.read@COMPANY']), {
      adjustmentId: p.id,
    });
    assert.ok(plain.lines.every((l) => !('valueDelta' in l) && !('fallbackUnitCost' in l)));
    const page = await listAdjustments(call(co, co.maker, ['inventory.read@COMPANY']), {
      status: 'POSTED',
    });
    assert.ok(page.items.some((a) => a.id === p.id && a.lineCount === 2));
  });

  it('AT-ADJ-02: maker-checker approve dan reject', async () => {
    const co = await setup();
    const p = await pending(co, [{ skuId: co.skus[0], quantityDelta: '-1' }]);
    for (const fn of [approveAdjustment, rejectAdjustment]) {
      await rejectsCode(
        fn(call(co, co.maker, MANAGER), {
          adjustmentId: p.id,
          expectedUpdatedAt: p.updatedAt,
          reason: 'tolak',
          idempotencyKey: key(),
        }),
        'FORBIDDEN',
        `pembuat ${fn.name}`,
      );
    }
    // Satu pemegang: company baru tanpa approver kedua.
    const solo = await companyFixture();
    solo.maker = await member(solo, MANAGER);
    solo.checker = solo.maker;
    const sp = await pending(solo, [
      { skuId: solo.skus[0], quantityDelta: '2', fallbackUnitCost: '5' },
    ]);
    const self = await approveAdjustment(call(solo, solo.maker, MANAGER), {
      adjustmentId: sp.id,
      expectedUpdatedAt: sp.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(self.status, 'POSTED');
    assert.equal(self.selfApproved, true);
    const sp2 = await pending(solo, [{ skuId: solo.skus[0], quantityDelta: '-1' }]);
    const rej = await rejectAdjustment(call(solo, solo.maker, MANAGER), {
      adjustmentId: sp2.id,
      expectedUpdatedAt: sp2.updatedAt,
      reason: 'salah input',
      idempotencyKey: key(),
    });
    assert.equal(rej.status, 'REJECTED');
    assert.equal(rej.selfApproved, true);
    // Approver lain ber-scope WAREHOUSE atas gudang dokumen → pembuat bukan satu-satunya.
    await member(solo, ['inventory.adjustment.approve@WAREHOUSE'], 'WAREHOUSE', solo.w1);
    const sp3 = await pending(solo, [{ skuId: solo.skus[0], quantityDelta: '-1' }]);
    await rejectsCode(
      approveAdjustment(call(solo, solo.maker, MANAGER), {
        adjustmentId: sp3.id,
        expectedUpdatedAt: sp3.updatedAt,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'approver WAREHOUSE lain ada',
    );
  });

  it('AT-ADJ-06: tanpa pengesahan / mapping hilang / tanpa akuntansi → ditolak, tetap PENDING', async () => {
    const tryApprove = async (co, code, label) => {
      const p = await pending(co, [
        { skuId: co.skus[0], quantityDelta: '1', fallbackUnitCost: '10' },
      ]);
      await rejectsCode(
        approveAdjustment(call(co, co.checker, MANAGER), {
          adjustmentId: p.id,
          expectedUpdatedAt: p.updatedAt,
          idempotencyKey: key(),
        }),
        code,
        label,
      );
      const after = await getAdjustment(call(co, co.maker, MANAGER), { adjustmentId: p.id });
      assert.equal(after.status, 'PENDING_APPROVAL', label);
      assert.equal(await count('inventory_postings', co.companyId), 0, label);
    };
    await tryApprove(
      await setup({ stock: false, approve: false }),
      'POLICY_APPROVAL_REQUIRED',
      'tanpa pengesahan',
    );
    await tryApprove(
      await setup({ stock: false, provision: false }),
      'ACCOUNT_MAPPING_MISSING',
      'tanpa akuntansi',
    );
    const co = await setup({ stock: false });
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(
        `DELETE FROM account_mappings WHERE company_id = $1 AND purpose = 'INVENTORY_ADJUSTMENT'`,
        [co.companyId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await tryApprove(co, 'ACCOUNT_MAPPING_MISSING', 'mapping hilang');
  });

  it('AT-ADJ-09: adjustment bernilai 0 → POSTED, link NO_GL_IMPACT tanpa jurnal', async () => {
    const co = await setup({ stock: false });
    const p = await pending(
      co,
      [{ skuId: co.skus[0], quantityDelta: '5', fallbackUnitCost: '0' }],
      {
        reason: 'FOUND',
      },
    );
    const done = await approveAdjustment(call(co, co.checker, MANAGER), {
      adjustmentId: p.id,
      expectedUpdatedAt: p.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(done.status, 'POSTED');
    assert.deepEqual(done.journals, [
      { postingPurpose: 'P-12', journalEntryId: null, journalNumber: null },
    ]);
    assert.equal(await count('journal_entries', co.companyId), 0);
  });

  it('AT-ADJ-03: requires_approval = false → submit langsung POSTED', async () => {
    const co = await setup();
    setAdjustmentApprovalOverrideForTests((id) => id !== co.companyId);
    try {
      const p = await pending(co, [{ skuId: co.skus[0], quantityDelta: '-2' }]);
      assert.equal(p.status, 'POSTED');
      assert.equal(p.decidedBy, co.maker);
      assert.equal(p.selfApproved, false);
      assert.equal(await onHand(co, co.skus[0]), 8);
    } finally {
      setAdjustmentApprovalOverrideForTests(null);
    }
  });

  it('AT-ADJ-04: keluar melebihi stok saat approve → INSUFFICIENT_STOCK, tetap PENDING', async () => {
    const co = await setup();
    const p = await pending(co, [{ skuId: co.skus[0], quantityDelta: '-11' }]);
    const before = await count('journal_entries', co.companyId);
    await rejectsCode(
      approveAdjustment(call(co, co.checker, MANAGER), {
        adjustmentId: p.id,
        expectedUpdatedAt: p.updatedAt,
        idempotencyKey: key(),
      }),
      'INSUFFICIENT_STOCK',
      'stok kurang',
    );
    const after = await getAdjustment(call(co, co.maker, MANAGER), { adjustmentId: p.id });
    assert.equal(after.status, 'PENDING_APPROVAL');
    assert.equal(await count('journal_entries', co.companyId), before);
    assert.equal(await onHand(co, co.skus[0]), 10);
  });

  it('AT-ADJ-05: fallbackUnitCost — izin, tanda, wajib saat submit', async () => {
    const co = await setup();
    const noCostSet = MANAGER.filter((p) => !p.startsWith('inventory.cost.set'));
    await rejectsCode(
      createAdjustment(call(co, co.maker, noCostSet), {
        warehouseId: co.w1,
        reason: 'FOUND',
        lines: [{ skuId: co.skus[1], quantityDelta: '1', fallbackUnitCost: '9' }],
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'tanpa cost.set',
    );
    await rejectsCode(
      createAdjustment(call(co, co.maker, MANAGER), {
        warehouseId: co.w1,
        reason: 'DAMAGE',
        lines: [{ skuId: co.skus[0], quantityDelta: '-1', fallbackUnitCost: '9' }],
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'fallback pada delta negatif',
    );
    const a = await createAdjustment(call(co, co.maker, noCostSet), {
      warehouseId: co.w1,
      reason: 'FOUND',
      lines: [{ skuId: co.skus[2], quantityDelta: '1' }],
      idempotencyKey: key(),
    });
    await rejectsCode(
      submitAdjustment(call(co, co.maker, noCostSet), {
        adjustmentId: a.id,
        expectedUpdatedAt: a.updatedAt,
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'pool tanpa riwayat tanpa nilai',
    );
    // Pool SKU 0 sudah punya riwayat (100): baris masuk tanpa fallback boleh.
    const ok = await pending(co, [{ skuId: co.skus[0], quantityDelta: '1' }], { reason: 'FOUND' });
    assert.equal(ok.status, 'PENDING_APPROVAL');
  });

  it('AT-ADJ-07: approve paralel, replay, versi basi', async () => {
    const co = await setup();
    const p = await pending(co, [{ skuId: co.skus[0], quantityDelta: '-1' }]);
    const args = { adjustmentId: p.id, expectedUpdatedAt: p.updatedAt };
    const keys = [key(), key()];
    const results = await Promise.allSettled(
      keys.map((k) =>
        approveAdjustment(call(co, co.checker, MANAGER), { ...args, idempotencyKey: k }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    assert.equal(ok.length, 1, 'tepat satu approve berhasil');
    const err = results.find((r) => r.status === 'rejected').reason;
    assert.ok(['CONFLICT', 'INVALID_STATE_TRANSITION'].includes(err.code), err.code);
    assert.equal(await count('inventory_postings', co.companyId), 2);
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    const replay = await approveAdjustment(call(co, co.checker, MANAGER), {
      ...args,
      idempotencyKey: keys[winner],
    });
    assert.equal(replay.updatedAt, results[winner].value.updatedAt, 'replay = hasil asal');
    await rejectsCode(
      approveAdjustment(call(co, co.checker, ['inventory.read@COMPANY']), {
        ...args,
        idempotencyKey: keys[winner],
      }),
      'FORBIDDEN',
      'replay tanpa izin',
    );
    await rejectsCode(
      submitAdjustment(call(co, co.maker, MANAGER), {
        adjustmentId: p.id,
        expectedUpdatedAt: p.updatedAt,
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'versi basi',
    );
  });

  it('AT-ADJ-08: update DRAFT oleh pembuat, IN_TRANSIT, company lain, tanpa izin', async () => {
    const co = await setup();
    const a = await createAdjustment(call(co, co.maker, MANAGER), {
      warehouseId: co.w1,
      reason: 'DAMAGE',
      lines: [{ skuId: co.skus[0], quantityDelta: '-1' }],
      idempotencyKey: key(),
    });
    await rejectsCode(
      updateAdjustment(call(co, co.checker, MANAGER), {
        adjustmentId: a.id,
        expectedUpdatedAt: a.updatedAt,
        lines: [{ skuId: co.skus[0], quantityDelta: '-2' }],
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'bukan pembuat',
    );
    const u = await updateAdjustment(call(co, co.maker, MANAGER), {
      adjustmentId: a.id,
      expectedUpdatedAt: a.updatedAt,
      reason: 'OTHER',
      note: 'pecah saat bongkar',
      lines: [
        { skuId: co.skus[0], quantityDelta: '-2' },
        { skuId: co.skus[0], quantityDelta: '-1', locationId: co.w1Rak },
      ],
      idempotencyKey: key(),
    });
    assert.equal(u.lines.length, 2);
    assert.equal(u.reason, 'OTHER');
    const s = await submitAdjustment(call(co, co.maker, MANAGER), {
      adjustmentId: u.id,
      expectedUpdatedAt: u.updatedAt,
      idempotencyKey: key(),
    });
    await rejectsCode(
      updateAdjustment(call(co, co.maker, MANAGER), {
        adjustmentId: s.id,
        expectedUpdatedAt: s.updatedAt,
        note: 'x',
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'update setelah submit',
    );
    await rejectsCode(
      createAdjustment(call(co, co.maker, MANAGER), {
        warehouseId: co.transit,
        reason: 'DAMAGE',
        lines: [{ skuId: co.skus[0], quantityDelta: '-1' }],
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'IN_TRANSIT',
    );
    const other = await companyFixture();
    const stranger = await member(other, MANAGER);
    await rejectsCode(
      getAdjustment(call(other, stranger, MANAGER), { adjustmentId: a.id }),
      'NOT_FOUND',
      'company lain',
    );
    await rejectsCode(
      approveAdjustment(call(co, co.checker, ['inventory.read@COMPANY']), {
        adjustmentId: randomUUID(),
        expectedUpdatedAt: s.updatedAt,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'tanpa izin, sebelum keberadaan',
    );
  });
});

describe('S3b stock opname', () => {
  const C = (co, user, perms = MANAGER) => call(co, user, perms);

  async function startCount(co, user = co.maker, perms = MANAGER, extra = {}) {
    const c = await createStockCount(C(co, user, perms), {
      warehouseId: co.w1,
      idempotencyKey: key(),
      ...extra,
    });
    return startStockCount(C(co, user, perms), {
      stockCountId: c.id,
      expectedUpdatedAt: c.updatedAt,
      idempotencyKey: key(),
    });
  }
  const record = (co, user, sc, counts, perms = MANAGER) =>
    recordStockCounts(C(co, user, perms), {
      stockCountId: sc.id,
      expectedUpdatedAt: sc.updatedAt,
      counts,
      idempotencyKey: key(),
    });
  const step = (fn, co, user, sc, perms = MANAGER) =>
    fn(C(co, user, perms), {
      stockCountId: sc.id,
      expectedUpdatedAt: sc.updatedAt,
      idempotencyKey: key(),
    });

  it('AT-CNT-01: alur penuh dengan movement sebelum dan sesudah dihitung', async () => {
    const co = await setup();
    const sc = await startCount(co);
    assert.match(sc.countNumber, /^CNT-\d{4}-\d{6}$/);
    assert.equal(sc.lines.length, 1);
    assert.equal(Number(sc.lines[0].snapshotQty), 10);
    // Movement sebelum dihitung: -2 (sistem 8).
    await moveStock(co, co.skus[0], '-2');
    const counted = await record(co, co.maker, sc, [
      { skuId: co.skus[0], locationId: co.w1Main, countedQty: '7' },
    ]);
    assert.equal(Number(counted.lines[0].systemQtyAtCount), 8);
    assert.equal(Number(counted.lines[0].varianceQty), -1);
    // Movement sesudah dihitung (penjualan selama menunggu approval): -3 → tidak jadi selisih.
    await moveStock(co, co.skus[0], '-3');
    const sub = await step(submitStockCount, co, co.maker, counted);
    const app = await step(approveStockCount, co, co.checker, sub);
    assert.equal(app.status, 'APPROVED');
    const done = await step(postStockCount, co, co.checker, app);
    assert.equal(done.status, 'POSTED');
    assert.ok(done.postingId);
    assert.deepEqual(
      done.journals.map((j) => j.postingPurpose),
      ['P-13'],
    );
    assert.equal(await onHand(co, co.skus[0]), 4, '10 − 2 − 3 + (−1)');
  });

  it('AT-CNT-02: submit baris belum dihitung; tanpa selisih → POSTED tanpa posting', async () => {
    const co = await setup();
    const sc = await startCount(co);
    await rejectsCode(
      step(submitStockCount, co, co.maker, sc),
      'VALIDATION_FAILED',
      'belum dihitung',
    );
    const counted = await record(co, co.maker, sc, [
      { skuId: co.skus[0], locationId: co.w1Main, countedQty: '10' },
    ]);
    const sub = await step(submitStockCount, co, co.maker, counted);
    const app = await step(approveStockCount, co, co.checker, sub);
    const before = await count('inventory_postings', co.companyId);
    const done = await step(postStockCount, co, co.checker, app);
    assert.equal(done.status, 'POSTED');
    assert.equal(done.postingId, null);
    assert.equal(await count('inventory_postings', co.companyId), before);
    const part = await startCount(co, co.maker, MANAGER, { skuIds: [co.skus[0]] });
    await rejectsCode(
      record(co, co.maker, part, [{ skuId: co.skus[1], locationId: co.w1Main, countedQty: '1' }]),
      'VALIDATION_FAILED',
      'SKU di luar scope',
    );
  });

  it('AT-CNT-03: lebih dan kurang → dua jurnal; replay post', async () => {
    const co = await setup();
    const sc = await startCount(co);
    const counted = await record(co, co.maker, sc, [
      { skuId: co.skus[0], locationId: co.w1Main, countedQty: '9' },
      { skuId: co.skus[0], locationId: co.w1Rak, countedQty: '2' },
    ]);
    const sub = await step(submitStockCount, co, co.maker, counted);
    const app = await step(approveStockCount, co, co.checker, sub);
    const base = { stockCountId: app.id, expectedUpdatedAt: app.updatedAt };
    const keys = [key(), key()];
    const results = await Promise.allSettled(
      keys.map((k) => postStockCount(C(co, co.checker), { ...base, idempotencyKey: k })),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'satu post berhasil');
    const winner = results.findIndex((r) => r.status === 'fulfilled');
    const args = { ...base, idempotencyKey: keys[winner] };
    const done = results[winner].value;
    assert.deepEqual(
      done.journals.map((j) => j.postingPurpose),
      ['P-12', 'P-13'],
    );
    const replay = await postStockCount(C(co, co.checker), args);
    assert.equal(replay.updatedAt, done.updatedAt);
    assert.equal(await onHand(co, co.skus[0]), 11);
  });

  it('AT-CNT-04: scope WAREHOUSE W1', async () => {
    const co = await setup();
    const opGrants = [
      'inventory.read@WAREHOUSE',
      'inventory.stockCount.create@WAREHOUSE',
      'inventory.stockCount.submit@WAREHOUSE',
    ];
    const op = await member(co, opGrants, 'WAREHOUSE', co.w1);
    const perms = opGrants;
    const sc = await startCount(co, op, perms);
    const counted = await record(
      co,
      op,
      sc,
      [{ skuId: co.skus[0], locationId: co.w1Main, countedQty: '10' }],
      perms,
    );
    const sub = await step(submitStockCount, co, op, counted, perms);
    assert.equal(sub.status, 'SUBMITTED');
    await rejectsCode(
      createStockCount(C(co, op, perms), { warehouseId: co.w2, idempotencyKey: key() }),
      'FORBIDDEN',
      'gudang W2',
    );
    await rejectsCode(step(approveStockCount, co, op, sub, perms), 'FORBIDDEN', 'approve');
    await rejectsCode(step(postStockCount, co, op, sub, perms), 'FORBIDDEN', 'post');
    const list = await listStockCounts(C(co, op, perms), {});
    assert.ok(list.items.every((x) => x.warehouseId === co.w1));
  });

  it('AT-CNT-05: kekurangan fisik pada stok yang direservasi → INSUFFICIENT_STOCK', async () => {
    const co = await setup();
    await runInventoryUnit(pool, C(co, co.maker).ctx, (tx) =>
      reserve(
        tx,
        {
          tenantId: co.tenantId,
          companyId: co.companyId,
          userId: co.maker,
          correlationId: randomUUID(),
        },
        {
          sourceType: 'ORDER_LINE',
          lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '8' }],
        },
      ),
    );
    const sc = await startCount(co);
    const counted = await record(co, co.maker, sc, [
      { skuId: co.skus[0], locationId: co.w1Main, countedQty: '5' },
    ]);
    const sub = await step(submitStockCount, co, co.maker, counted);
    const app = await step(approveStockCount, co, co.checker, sub);
    await rejectsCode(step(postStockCount, co, co.checker, app), 'INSUFFICIENT_STOCK', 'reservasi');
    const still = await getStockCount(C(co, co.maker), { stockCountId: app.id });
    assert.equal(still.status, 'APPROVED');
  });

  it('AT-CNT-06: maker-checker penghitung, recount, cancel, baris temuan', async () => {
    const co = await setup();
    const counter = await member(co, [...CREATOR, 'inventory.stockCount.approve@COMPANY']);
    const sc = await startCount(co);
    let cur = await record(
      co,
      counter,
      sc,
      [{ skuId: co.skus[0], locationId: co.w1Main, countedQty: '9' }],
      CREATOR,
    );
    await moveStock(co, co.skus[0], '-1');
    // Koreksi salah ketik tanpa recount: acuan tetap 10.
    cur = await record(
      co,
      counter,
      cur,
      [{ skuId: co.skus[0], locationId: co.w1Main, countedQty: '8' }],
      CREATOR,
    );
    assert.equal(Number(cur.lines[0].systemQtyAtCount), 10);
    // Hitung ulang: acuan pindah ke 9.
    cur = await record(
      co,
      counter,
      cur,
      [{ skuId: co.skus[0], locationId: co.w1Main, countedQty: '8', recount: true }],
      CREATOR,
    );
    assert.equal(Number(cur.lines[0].systemQtyAtCount), 9);
    // Barang temuan di pool tanpa riwayat: submit wajib fallback.
    cur = await record(
      co,
      counter,
      cur,
      [{ skuId: co.skus[2], locationId: co.w1Main, countedQty: '3' }],
      CREATOR,
    );
    await rejectsCode(
      step(submitStockCount, co, co.maker, cur),
      'VALIDATION_FAILED',
      'temuan tanpa fallback',
    );
    await rejectsCode(
      record(co, co.maker, cur, [
        { skuId: co.skus[2], locationId: co.w1Main, countedQty: '3', fallbackUnitCost: '40' },
      ]),
      'VALIDATION_FAILED',
      'koreksi hitungan orang lain',
    );
    await rejectsCode(
      record(
        co,
        counter,
        cur,
        [{ skuId: co.skus[2], locationId: co.w1Main, countedQty: '3', fallbackUnitCost: null }],
        CREATOR,
      ),
      'FORBIDDEN',
      'kosongkan fallback tanpa cost.set',
    );
    cur = await record(co, co.maker, cur, [
      {
        skuId: co.skus[2],
        locationId: co.w1Main,
        countedQty: '3',
        recount: true,
        fallbackUnitCost: '40',
      },
    ]);
    // co.maker kini penghitung juga → tidak boleh approve; co.checker boleh.
    const sub = await step(submitStockCount, co, co.maker, cur);
    await rejectsCode(step(approveStockCount, co, co.maker, sub), 'FORBIDDEN', 'pengaju approve');
    await rejectsCode(
      step(approveStockCount, co, counter, sub, [
        ...CREATOR,
        'inventory.stockCount.approve@COMPANY',
      ]),
      'FORBIDDEN',
      'penghitung (bukan pengaju) approve',
    );
    const app = await step(approveStockCount, co, co.checker, sub);
    await rejectsCode(
      cancelStockCount(C(co, counter, CREATOR), {
        stockCountId: app.id,
        expectedUpdatedAt: app.updatedAt,
        reason: 'ulang',
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'cancel APPROVED tanpa approve',
    );
    const can = await cancelStockCount(C(co, co.checker), {
      stockCountId: app.id,
      expectedUpdatedAt: app.updatedAt,
      reason: 'hitung ulang besok',
      idempotencyKey: key(),
    });
    assert.equal(can.status, 'CANCELLED');
  });

  it('AT-CNT-07: semua approver adalah pembuat → salah satu boleh menyetujui (DEC-R1A-11)', async () => {
    // Pemegang approve hanya maker (pengaju) dan checker (penghitung).
    const co = await setup();
    let cur = await startCount(co);
    cur = await record(co, co.checker, cur, [
      { skuId: co.skus[0], locationId: co.w1Main, countedQty: '10' },
    ]);
    const sub = await step(submitStockCount, co, co.maker, cur);
    const app = await step(approveStockCount, co, co.maker, sub);
    assert.equal(app.status, 'APPROVED');
    assert.equal(app.selfApproved, true);
    // Pemegang ketiga yang bukan pembuat → pembuat tidak boleh menyetujui (AT-CNT-06 juga).
    const co2 = await setup();
    const third = await member(co2, MANAGER);
    let cur2 = await startCount(co2);
    cur2 = await record(co2, co2.checker, cur2, [
      { skuId: co2.skus[0], locationId: co2.w1Main, countedQty: '10' },
    ]);
    const sub2 = await step(submitStockCount, co2, co2.maker, cur2);
    await rejectsCode(step(approveStockCount, co2, co2.maker, sub2), 'FORBIDDEN', 'pengaju');
    await rejectsCode(step(approveStockCount, co2, co2.checker, sub2), 'FORBIDDEN', 'penghitung');
    const ok = await step(approveStockCount, co2, third, sub2);
    assert.equal(ok.selfApproved, false);
    // Penghitung juga boleh menjadi penyetuju bila semua approver adalah pembuat.
    const co3 = await setup();
    let cur3 = await startCount(co3);
    cur3 = await record(co3, co3.checker, cur3, [
      { skuId: co3.skus[0], locationId: co3.w1Main, countedQty: '10' },
    ]);
    const sub3 = await step(submitStockCount, co3, co3.maker, cur3);
    const app3 = await step(approveStockCount, co3, co3.checker, sub3);
    assert.equal(app3.selfApproved, true);
  });
});
