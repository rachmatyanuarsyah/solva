/**
 * R1a S3a — procedure baca inventory (kontrak 05 §2.1, scope gudang kontrak 04 §6).
 *
 * Handler dijalankan lewat koneksi `app_rw` (NOSUPERUSER, NOBYPASSRLS). Fixture
 * ditulis lewat koneksi admin; stok dibuat lewat mesin posting dengan port uji.
 *
 *   AT-WH-07     Lintas company: gudang/saldo/movement company lain → NOT_FOUND,
 *                daftar tidak memuat baris company lain.
 *   AT-WH-09     Scope WAREHOUSE W1: getBalance W2 → FORBIDDEN; daftar tanpa filter
 *                hanya memuat W1. Scope BRANCH: gudang dengan branch_id cabang itu.
 *   AT-INV-COST  Tanpa inventory.cost.read tidak ada inventoryValue/averageCost;
 *                inventoryCosting.getBalance tanpa izin → FORBIDDEN.
 *   RD-01        Urutan: tanpa permission → FORBIDDEN; gudang asing → NOT_FOUND
 *                sebelum validasi field lain; di luar himpunan → FORBIDDEN.
 *   RD-02        Paginasi cursor saldo, movement (posted_at turun), reservasi;
 *                limit > 100 dan cursor rusak → VALIDATION_FAILED.
 *   RD-03        Pencarian saldo per kode/nama SKU; onlyNonZero; IN_TRANSIT bertanda.
 *   RD-04        Gagal tertutup (review #101): grant @WAREHOUSE/@BRANCH lewat
 *                assignment COMPANY (dirakit loadActorGrants nyata) tidak memberi
 *                akses seluruh company; grant @COMPANY lewat jalur yang sama memberi.
 *   RD-05        Escape LIKE (A_B vs AXB); paginasi reservasi > 1 baris; movement
 *                dengan posted_at kembar; from/to tanpa zona dan warehouseId kosong
 *                → VALIDATION_FAILED.
 *
 * PostgreSQL nyata, data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva_it \
 *   APP_DATABASE_URL=postgres://app_rw:app_rw@127.0.0.1:5432/solva_it \
 *     pnpm --filter @solva/domain test:inventory:read
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  ensureCompanyWarehouses,
  getInventoryBalance,
  getInventoryCostBalance,
  listInventoryBalances,
  listInventoryMovements,
  listInventoryReservations,
  listLocations,
  listWarehouses,
  loadActorGrants,
  reserve,
  runInventoryUnit,
  seedRegistry,
} from '../../dist/index.js';
import { createInventoryPoster } from '../../dist/testing.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
// S3b (0013): effective_period_id ber-FK ke accounting_periods → port uji membaca
// periode nyata company (disiapkan accounting_provision_company di fixture).
async function testPeriod(tx, { scope }) {
  const { rows } = await tx.query(
    `SELECT id FROM accounting_periods
      WHERE tenant_id = $1 AND company_id = $2 AND start_date <= current_date
      ORDER BY start_date DESC LIMIT 1`,
    [scope.tenantId, scope.companyId],
  );
  return rows[0].id;
}

const post = createInventoryPoster({
  resolvePostingPeriod: testPeriod,
  writeInventoryJournal: async () => [
    { postingPurpose: 'P-12', journalEntryId: null, skipReason: 'NO_GL_IMPACT' },
  ],
});

let admin;
let pool;
const PLAN_ID = randomUUID();
let tenantId;
let A; // company utama
let B; // company lain, tenant sama

const READ_ALL = ['inventory.read@COMPANY'];
const READ_COST = ['inventory.read@COMPANY', 'inventory.cost.read@COMPANY'];

function ctxOf(co, permissions, userId = co.userId) {
  return {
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
  };
}
const call = (co, permissions = READ_ALL, userId = co.userId) => ({
  pool,
  ctx: ctxOf(co, permissions, userId),
});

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

async function makeUser() {
  const userId = randomUUID();
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [userId, `rd-${userId.slice(0, 8)}@example.com`],
  );
  return userId;
}

/** Role tenant dengan grant tertentu, di-assign ke user pada scope tertentu. */
async function assign(co, userId, grants, scopeType, target = {}) {
  const roleId = randomUUID();
  await admin.query(
    `INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`,
    [roleId, co.tenantId, `RD_${roleId.slice(0, 8)}`, co.userId],
  );
  for (const g of grants) {
    const [key, scope] = g.split('@');
    await admin.query(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), co.tenantId, roleId, key, scope, co.userId],
    );
  }
  await admin.query(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, branch_id, warehouse_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      randomUUID(),
      co.tenantId,
      scopeType === 'TENANT' ? null : co.companyId,
      userId,
      roleId,
      scopeType,
      target.branchId ?? null,
      target.warehouseId ?? null,
      co.userId,
    ],
  );
}

async function companyFixture() {
  const companyId = randomUUID();
  const userId = await makeUser();
  const branchId = randomUUID();
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT RD ${companyId.slice(0, 8)}`, userId],
    );
    await client.query(`SELECT accounting_provision_company($1, $2, $3)`, [
      tenantId,
      companyId,
      userId,
    ]);
    await client.query(
      `INSERT INTO branches (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'CB1', 'Cabang 1', $4)`,
      [branchId, tenantId, companyId, userId],
    );
    const wh = await ensureCompanyWarehouses(client, { tenantId, companyId, createdBy: userId });
    const uom = randomUUID();
    const prod = randomUUID();
    await client.query(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
      [uom, tenantId, companyId, userId],
    );
    await client.query(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
       VALUES ($1, $2, $3, 'Teh', 'teh', 'ACTIVE', $4)`,
      [prod, tenantId, companyId, userId],
    );
    const skus = [];
    for (const [code, name] of [
      ['TEH-HIJAU', 'Teh Hijau'],
      ['TEH-HITAM', 'Teh Hitam'],
      ['KOPI-01', 'Kopi Arabika'],
    ]) {
      const sku = randomUUID();
      await client.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8)`,
        [sku, tenantId, companyId, prod, code, name, uom, userId],
      );
      skus.push(sku);
    }
    // W2 milik cabang CB1 (uji scope BRANCH).
    const w2 = randomUUID();
    await client.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, branch_id, created_by)
       VALUES ($1, $2, $3, 'W2', 'Gudang 2', $4, $5)`,
      [w2, tenantId, companyId, branchId, userId],
    );
    await client.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, is_default, created_by)
       VALUES ($1, $2, $3, $4, 'MAIN', 'Main', true, $5)`,
      [randomUUID(), tenantId, companyId, w2, userId],
    );
    await client.query('COMMIT');
    return {
      tenantId,
      companyId,
      userId,
      branchId,
      w1: wh.defaultWarehouseId,
      w2,
      transit: wh.inTransitId,
      skus,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const unit = (co, fn) =>
  runInventoryUnit(pool, ctxOf(co, []), (tx) =>
    fn(tx, {
      tenantId: co.tenantId,
      companyId: co.companyId,
      userId: co.userId,
      correlationId: randomUUID(),
    }),
  );

const receipt = (co, wh, sku, quantity, inValue) =>
  unit(co, (tx, scope) =>
    post(tx, scope, {
      postingType: 'RECEIPT',
      sourceType: 'TEST',
      sourceId: randomUUID(),
      idempotencyKey: randomUUID(),
      documentDate: new Date().toISOString().slice(0, 10),
      occurredAt: new Date().toISOString(),
      lines: [{ warehouseId: wh, skuId: sku, movementType: 'RECEIPT_IN', quantity, inValue }],
    }),
  );

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 10 });
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'S3a RD') ON CONFLICT DO NOTHING`,
    [PLAN_ID, `S3ARD-${PLAN_ID.slice(0, 6)}`],
  );
  tenantId = randomUUID();
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `rd-${tenantId.slice(0, 8)}`, PLAN_ID],
  );
  A = await companyFixture();
  B = await companyFixture();
  // A: W1 punya 3 SKU, W2 punya 1 SKU; satu reservasi di W1.
  await receipt(A, A.w1, A.skus[0], '10', '1000');
  await receipt(A, A.w1, A.skus[1], '4', '200');
  await receipt(A, A.w1, A.skus[2], '1', '50');
  await receipt(A, A.w2, A.skus[0], '3', '360');
  await unit(A, (tx, scope) =>
    reserve(tx, scope, {
      sourceType: 'ORDER_LINE',
      lines: [{ sourceId: randomUUID(), skuId: A.skus[0], warehouseId: A.w1, qty: '2' }],
    }),
  );
  await receipt(B, B.w1, B.skus[0], '7', '70');
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S3a procedure baca inventory', () => {
  it('AT-WH-07: company lain → NOT_FOUND; daftar tanpa baris company lain', async () => {
    const c = call(A, READ_COST);
    await rejectsCode(
      getInventoryBalance(c, { warehouseId: B.w1, skuId: B.skus[0] }),
      'NOT_FOUND',
      'saldo B',
    );
    await rejectsCode(listLocations(c, { warehouseId: B.w1 }), 'NOT_FOUND', 'lokasi B');
    await rejectsCode(listInventoryMovements(c, { warehouseId: B.w1 }), 'NOT_FOUND', 'movement B');
    await rejectsCode(
      getInventoryBalance(c, { warehouseId: A.w1, skuId: B.skus[0] }),
      'NOT_FOUND',
      'SKU B',
    );
    const whs = await listWarehouses(c, { includeInactive: true });
    assert.ok(whs.every((w) => [A.w1, A.w2, A.transit].includes(w.id)));
    assert.equal(whs.length, 3);
    const bal = await listInventoryBalances(c, {});
    assert.ok(bal.items.every((r) => r.warehouseId === A.w1 || r.warehouseId === A.w2));
    const mov = await listInventoryMovements(c, {});
    assert.ok(mov.items.every((r) => r.warehouseId === A.w1 || r.warehouseId === A.w2));
  });

  it('AT-WH-09: scope WAREHOUSE W1 dan BRANCH (W2)', async () => {
    const u = await makeUser();
    await assign(A, u, ['inventory.read@WAREHOUSE'], 'WAREHOUSE', { warehouseId: A.w1 });
    const c = call(A, [], u); // tidak ada grant COMPANY/TENANT
    const own = await getInventoryBalance(c, { warehouseId: A.w1, skuId: A.skus[0] });
    assert.deepEqual(own, { onHand: '10', reserved: '2', available: '8' });
    await rejectsCode(
      getInventoryBalance(c, { warehouseId: A.w2, skuId: A.skus[0] }),
      'FORBIDDEN',
      'W2',
    );
    await rejectsCode(listLocations(c, { warehouseId: A.w2 }), 'FORBIDDEN', 'lokasi W2');
    const bal = await listInventoryBalances(c, {});
    assert.equal(bal.items.length, 3);
    assert.ok(bal.items.every((r) => r.warehouseId === A.w1));
    assert.deepEqual(
      (await listWarehouses(c, {})).map((w) => w.id),
      [A.w1],
    );
    const mov = await listInventoryMovements(c, {});
    assert.ok(mov.items.length >= 3 && mov.items.every((r) => r.warehouseId === A.w1));
    // Assignment WAREHOUSE di company A tidak berlaku di company B.
    await rejectsCode(listWarehouses(call(B, [], u), {}), 'FORBIDDEN', 'company B');

    const ub = await makeUser();
    await assign(A, ub, ['inventory.read@BRANCH'], 'BRANCH', { branchId: A.branchId });
    const cb = call(A, [], ub);
    assert.deepEqual(
      (await listWarehouses(cb, {})).map((w) => w.id),
      [A.w2],
    );
    await rejectsCode(
      getInventoryBalance(cb, { warehouseId: A.w1, skuId: A.skus[0] }),
      'FORBIDDEN',
      'W1 dari BRANCH',
    );

    // Assignment WAREHOUSE yang sudah dicabut tidak memberi akses.
    const ur = await makeUser();
    await assign(A, ur, ['inventory.read@WAREHOUSE'], 'WAREHOUSE', { warehouseId: A.w1 });
    await admin.query(`UPDATE role_assignments SET revoked_at = now() WHERE user_id = $1`, [ur]);
    await rejectsCode(listWarehouses(call(A, [], ur), {}), 'FORBIDDEN', 'assignment dicabut');
  });

  it('AT-INV-COST: nilai hanya dengan inventory.cost.read', async () => {
    const noCost = await getInventoryBalance(call(A, READ_ALL), {
      warehouseId: A.w1,
      skuId: A.skus[0],
    });
    assert.equal(noCost.inventoryValue, undefined);
    assert.equal(noCost.averageCost, undefined);
    const withCost = await getInventoryBalance(call(A, READ_COST), {
      warehouseId: A.w1,
      skuId: A.skus[0],
    });
    assert.deepEqual(withCost, {
      onHand: '10',
      reserved: '2',
      available: '8',
      inventoryValue: '1000',
      averageCost: '100',
    });
    const listNoCost = await listInventoryBalances(call(A, READ_ALL), {});
    assert.ok(listNoCost.items.every((r) => !('inventoryValue' in r) && !('averageCost' in r)));
    await rejectsCode(
      getInventoryCostBalance(call(A, READ_ALL), { warehouseId: A.w1, skuId: A.skus[0] }),
      'FORBIDDEN',
      'costing tanpa izin',
    );
    assert.deepEqual(
      await getInventoryCostBalance(call(A, ['inventory.cost.read@COMPANY']), {
        warehouseId: A.w2,
        skuId: A.skus[0],
      }),
      { quantity: '3', inventoryValue: '360', averageCost: '120' },
    );
    // Cost scope WAREHOUSE W2 saja: nilai muncul di W2, tidak di W1.
    const u = await makeUser();
    await assign(A, u, ['inventory.cost.read@WAREHOUSE'], 'WAREHOUSE', { warehouseId: A.w2 });
    const rows = (await listInventoryBalances(call(A, READ_ALL, u), {})).items;
    for (const r of rows) {
      assert.equal('inventoryValue' in r, r.warehouseId === A.w2, `nilai ${r.warehouseId}`);
    }
    // SKU tanpa saldo di gudang: nol, bukan error.
    assert.deepEqual(
      await getInventoryBalance(call(A, READ_ALL), { warehouseId: A.w2, skuId: A.skus[2] }),
      { onHand: '0', reserved: '0', available: '0' },
    );
  });

  it('RD-01: urutan FORBIDDEN → NOT_FOUND → FORBIDDEN gudang → validasi', async () => {
    await rejectsCode(listWarehouses(call(A, []), {}), 'FORBIDDEN', 'tanpa permission');
    await rejectsCode(
      listWarehouses(call(A, ['inventory.read@OWN_RECORD']), {}),
      'FORBIDDEN',
      'OWN_RECORD',
    );
    await rejectsCode(
      getInventoryBalance(call(A, READ_ALL), { warehouseId: randomUUID(), skuId: 'bukan-uuid' }),
      'NOT_FOUND',
      'gudang asing sebelum validasi skuId',
    );
    await rejectsCode(
      getInventoryBalance(call(A, READ_ALL), { warehouseId: 'bukan-uuid', skuId: A.skus[0] }),
      'NOT_FOUND',
      'warehouseId rusak',
    );
    const u = await makeUser();
    await assign(A, u, ['inventory.read@WAREHOUSE'], 'WAREHOUSE', { warehouseId: A.w1 });
    await rejectsCode(
      getInventoryBalance(call(A, [], u), { warehouseId: A.w2, skuId: 'bukan-uuid' }),
      'FORBIDDEN',
      'di luar himpunan sebelum validasi',
    );
    await rejectsCode(
      getInventoryBalance(call(A, READ_ALL), { warehouseId: A.w1, skuId: 'bukan-uuid' }),
      'VALIDATION_FAILED',
      'skuId rusak',
    );
    // Huruf besar diterima.
    const up = await getInventoryBalance(call(A, READ_ALL), {
      warehouseId: A.w1.toUpperCase(),
      skuId: A.skus[0].toUpperCase(),
    });
    assert.equal(up.onHand, '10');
  });

  it('RD-02: paginasi cursor dan batas limit', async () => {
    const c = call(A, READ_ALL);
    const seen = [];
    let cursor;
    do {
      const page = await listInventoryBalances(c, { limit: 1, cursor });
      assert.ok(page.items.length <= 1);
      seen.push(...page.items.map((r) => `${r.warehouseId}|${r.skuId}`));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.equal(seen.length, 4);
    assert.equal(new Set(seen).size, 4);

    const all = (await listInventoryMovements(c, { limit: 100 })).items;
    const p1 = await listInventoryMovements(c, { limit: 2 });
    const p2 = await listInventoryMovements(c, { limit: 2, cursor: p1.nextCursor });
    assert.deepEqual(
      [...p1.items, ...p2.items].map((m) => m.id),
      all.slice(0, 4).map((m) => m.id),
    );
    for (let i = 1; i < all.length; i += 1) {
      assert.ok(all[i - 1].postedAt >= all[i].postedAt, 'urut posted_at turun');
    }
    assert.ok(all.every((m) => m.postingType === 'RECEIPT' && /^\d+$/.test(m.quantityDelta)));
    const w2only = await listInventoryMovements(c, { warehouseId: A.w2, skuId: A.skus[0] });
    assert.equal(w2only.items.length, 1);
    assert.equal(w2only.items[0].quantityDelta, '3');
    assert.equal(w2only.items[0].skuCode, 'TEH-HIJAU');
    assert.equal(w2only.items[0].skuName, 'Teh Hijau');

    const rsv = await listInventoryReservations(c, { status: 'ACTIVE' });
    assert.equal(rsv.items.length, 1);
    assert.equal(rsv.items[0].quantityRemaining, '2');
    assert.equal(rsv.items[0].skuCode, 'TEH-HIJAU');
    assert.equal((await listInventoryReservations(c, { status: 'CLOSED' })).items.length, 0);

    await rejectsCode(listInventoryBalances(c, { limit: 101 }), 'VALIDATION_FAILED', 'limit 101');
    await rejectsCode(
      listInventoryMovements(c, { cursor: 'rusak!' }),
      'VALIDATION_FAILED',
      'cursor',
    );
    await rejectsCode(
      listInventoryReservations(c, { status: 'OPEN' }),
      'VALIDATION_FAILED',
      'status tak dikenal',
    );
  });

  it('RD-03: pencarian SKU, onlyNonZero, IN_TRANSIT bertanda', async () => {
    const c = call(A, READ_ALL);
    const teh = await listInventoryBalances(c, { search: 'teh', warehouseId: A.w1 });
    assert.deepEqual(teh.items.map((r) => r.skuCode).sort(), ['TEH-HIJAU', 'TEH-HITAM']);
    const kopi = await listInventoryBalances(c, { search: 'arabika' });
    assert.deepEqual(
      kopi.items.map((r) => r.skuName),
      ['Kopi Arabika'],
    );
    assert.equal((await listInventoryBalances(c, { search: '100%_' })).items.length, 0);
    assert.equal((await listInventoryBalances(c, { onlyNonZero: true })).items.length, 4);
    const whs = await listWarehouses(c, {});
    const transit = whs.find((w) => w.id === A.transit);
    assert.equal(transit?.type, 'IN_TRANSIT');
    assert.deepEqual(
      (await listWarehouses(c, { type: 'PHYSICAL' })).map((w) => w.id).sort(),
      [A.w1, A.w2].sort(),
    );
    const locs = await listLocations(c, { warehouseId: A.w1 });
    assert.equal(locs.length, 1);
    assert.equal(locs[0].isDefault, true);
  });

  it('RD-04: gagal tertutup untuk grant @WAREHOUSE lewat assignment COMPANY', async () => {
    const realPerms = async (co, userId) => {
      const client = await admin.connect();
      try {
        const g = await loadActorGrants(client, co.tenantId, userId, { companyId: co.companyId });
        return g.grants.map((x) => `${x.permissionKey}@${x.scope}`);
      } finally {
        client.release();
      }
    };
    const u = await makeUser();
    await assign(A, u, ['inventory.read@WAREHOUSE', 'inventory.cost.read@WAREHOUSE'], 'COMPANY');
    const perms = await realPerms(A, u);
    assert.deepEqual(perms.sort(), ['inventory.cost.read@WAREHOUSE', 'inventory.read@WAREHOUSE']);
    await rejectsCode(listWarehouses(call(A, perms, u), {}), 'FORBIDDEN', '@WAREHOUSE via COMPANY');
    await rejectsCode(
      getInventoryBalance(call(A, perms, u), { warehouseId: A.w1, skuId: A.skus[0] }),
      'FORBIDDEN',
      'getBalance @WAREHOUSE via COMPANY',
    );
    // Assignment WAREHOUSE tambahan: hanya gudang itu, tanpa nilai di gudang lain.
    await assign(A, u, ['inventory.read@WAREHOUSE'], 'WAREHOUSE', { warehouseId: A.w2 });
    assert.deepEqual(
      (await listWarehouses(call(A, perms, u), {})).map((w) => w.id),
      [A.w2],
    );

    // Grant @WAREHOUSE lewat assignment BRANCH: tidak menunjuk gudang → tanpa akses.
    const uw = await makeUser();
    await assign(A, uw, ['inventory.read@WAREHOUSE'], 'BRANCH', { branchId: A.branchId });
    await rejectsCode(listWarehouses(call(A, [], uw), {}), 'FORBIDDEN', '@WAREHOUSE via BRANCH');

    const uc = await makeUser();
    await assign(A, uc, ['inventory.read@COMPANY'], 'COMPANY');
    const permsC = await realPerms(A, uc);
    assert.deepEqual(permsC, ['inventory.read@COMPANY']);
    assert.equal((await listWarehouses(call(A, permsC, uc), {})).length, 3);
  });

  it('RD-05: escape LIKE, paginasi reservasi dan movement kembar, validasi waktu', async () => {
    const co = await companyFixture();
    const c = call(co, READ_ALL);
    const extra = {};
    for (const code of ['A_B', 'AXB']) {
      const id = randomUUID();
      const { rows } = await admin.query(`SELECT product_id, base_uom_id FROM skus WHERE id = $1`, [
        co.skus[0],
      ]);
      await admin.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'ACTIVE', $7)`,
        [id, co.tenantId, co.companyId, rows[0].product_id, code, rows[0].base_uom_id, co.userId],
      );
      extra[code] = id;
    }
    // Satu posting 4 baris → 4 movement dengan posted_at sama.
    await unit(co, (tx, scope) =>
      post(tx, scope, {
        postingType: 'RECEIPT',
        sourceType: 'TEST',
        sourceId: randomUUID(),
        idempotencyKey: randomUUID(),
        documentDate: new Date().toISOString().slice(0, 10),
        occurredAt: new Date().toISOString(),
        lines: [extra.A_B, extra.AXB, co.skus[0], co.skus[1]].map((skuId) => ({
          warehouseId: co.w1,
          skuId,
          movementType: 'RECEIPT_IN',
          quantity: '5',
          inValue: '5',
        })),
      }),
    );
    const found = await listInventoryBalances(c, { search: 'A_B' });
    assert.deepEqual(
      found.items.map((r) => r.skuCode),
      ['A_B'],
    );

    const all = (await listInventoryMovements(c, { limit: 100 })).items;
    assert.equal(all.length, 4);
    assert.equal(new Set(all.map((m) => m.postedAt)).size, 1, 'posted_at kembar');
    const seen = [];
    let cursor;
    do {
      const page = await listInventoryMovements(c, { limit: 1, cursor });
      seen.push(...page.items.map((m) => m.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.deepEqual(
      seen,
      all.map((m) => m.id),
    );

    for (let i = 0; i < 3; i += 1) {
      await unit(co, (tx, scope) =>
        reserve(tx, scope, {
          sourceType: 'ORDER_LINE',
          lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '1' }],
        }),
      );
    }
    const rs = [];
    cursor = undefined;
    do {
      const page = await listInventoryReservations(c, { limit: 1, cursor });
      rs.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.equal(rs.length, 3);
    assert.equal(new Set(rs).size, 3);
    assert.deepEqual(rs, [...rs].sort().reverse());

    await rejectsCode(
      listInventoryMovements(c, { from: '2026-12-18T00:00:00' }),
      'VALIDATION_FAILED',
      'from tanpa zona',
    );
    await rejectsCode(listInventoryMovements(c, { to: '1' }), 'VALIDATION_FAILED', 'to "1"');
    const future = await listInventoryMovements(c, { from: '2999-01-01T00:00:00Z' });
    assert.equal(future.items.length, 0);
    await rejectsCode(
      getInventoryBalance(c, { skuId: co.skus[0] }),
      'VALIDATION_FAILED',
      'warehouseId kosong',
    );
  });
});
