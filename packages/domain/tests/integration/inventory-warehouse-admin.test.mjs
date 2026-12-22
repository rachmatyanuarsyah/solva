/**
 * R1a S3a — mutation gudang dan lokasi (kontrak 05 §2.1, kontrak 04 §6 butir 4,
 * DEC-R1A-04). Handler lewat koneksi `app_rw`; fixture lewat koneksi admin.
 *
 *   WA-01  create gudang: PHYSICAL + lokasi default MAIN; kode ganda → CONFLICT;
 *          replay idempotency; payload beda dengan kunci sama → IDEMPOTENCY_CONFLICT.
 *   WA-02  Permission: tanpa `inventory.warehouse.manage` → FORBIDDEN; scope
 *          WAREHOUSE tidak dapat membuat gudang tetapi dapat mengelola lokasi
 *          gudangnya; gudang lain → FORBIDDEN; gudang asing → NOT_FOUND sebelum
 *          validasi; company lain → NOT_FOUND.
 *   WA-03  update gudang: IN_TRANSIT hanya nama; default tidak dapat dinonaktifkan/
 *          non-sellable; bersaldo tidak dapat dinonaktifkan; expectedUpdatedAt basi
 *          → CONFLICT; cabang asing → VALIDATION_FAILED.
 *   WA-04  setDefault gudang: default lama dilepas; target nonaktif/IN_TRANSIT ditolak.
 *   WA-05  Lokasi: create/update/setDefault; lokasi sistem terkunci; default tidak
 *          dapat dinonaktifkan; bersaldo tidak dapat dinonaktifkan.
 *   WA-06  Review #110: kunci `undefined` tidak menghapus branch/address; address
 *          non-plain-object, kode non-ASCII, NUL → VALIDATION_FAILED; assignment
 *          BRANCH mengelola lokasi gudang cabangnya; grant @WAREHOUSE lewat
 *          assignment COMPANY → FORBIDDEN (#102); gudang bereservasi tidak dapat
 *          dibuat non-sellable; setDefault konkuren tanpa error, tepat satu default.
 *
 * PostgreSQL nyata, data sintetis.
 *   DATABASE_URL=… APP_DATABASE_URL=… pnpm --filter @solva/domain test:inventory:admin
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  createLocation,
  createWarehouse,
  ensureCompanyWarehouses,
  setDefaultLocation,
  setDefaultWarehouse,
  updateLocation,
  updateWarehouse,
  listLocations,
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

const MANAGE = ['inventory.warehouse.manage@COMPANY', 'inventory.read@COMPANY'];
const key = () => randomUUID();
const whRow = (co, id) =>
  admin.query(`SELECT * FROM warehouses WHERE id = $1`, [id]).then((r) => r.rows[0]);

describe('S3a mutation gudang dan lokasi', () => {
  it('WA-01: create gudang + lokasi MAIN; kode ganda; idempotency', async () => {
    const c = call(B, MANAGE);
    const k = key();
    const w = await createWarehouse(c, { code: 'gd-3', name: ' Gudang 3 ', idempotencyKey: k });
    assert.equal(w.code, 'GD-3');
    assert.equal(w.name, 'Gudang 3');
    assert.equal(w.type, 'PHYSICAL');
    assert.equal(w.isDefault, false);
    assert.equal(w.isSellable, true);
    const locs = await listLocations(c, { warehouseId: w.id });
    assert.deepEqual(
      locs.map((l) => [l.code, l.isDefault]),
      [['MAIN', true]],
    );
    const again = await createWarehouse(c, { code: 'gd-3', name: ' Gudang 3 ', idempotencyKey: k });
    assert.equal(again.id, w.id, 'replay');
    await rejectsCode(
      createWarehouse(c, { code: 'GD-4', name: 'Lain', idempotencyKey: k }),
      'IDEMPOTENCY_CONFLICT',
      'kunci sama payload beda',
    );
    await rejectsCode(
      createWarehouse(c, { code: 'GD-3', name: 'Dobel', idempotencyKey: key() }),
      'CONFLICT',
      'kode ganda',
    );
    await rejectsCode(
      createWarehouse(c, { code: 'bad code!', name: '', idempotencyKey: key() }),
      'VALIDATION_FAILED',
      'kode/nama',
    );
  });

  it('WA-02: permission dan himpunan gudang', async () => {
    await rejectsCode(
      createWarehouse(call(A, READ_ALL), { code: 'X1', name: 'X', idempotencyKey: key() }),
      'FORBIDDEN',
      'tanpa manage',
    );
    const u = await makeUser();
    await assign(A, u, ['inventory.warehouse.manage@WAREHOUSE'], 'WAREHOUSE', {
      warehouseId: A.w2,
    });
    const cu = call(A, [], u);
    await rejectsCode(
      createWarehouse(cu, { code: 'X2', name: 'X', idempotencyKey: key() }),
      'FORBIDDEN',
      'scope WAREHOUSE tidak dapat membuat gudang',
    );
    const loc = await createLocation(cu, {
      warehouseId: A.w2,
      code: 'rak-1',
      name: 'Rak 1',
      idempotencyKey: key(),
    });
    assert.equal(loc.code, 'RAK-1');
    assert.equal(loc.isDefault, false);
    await rejectsCode(
      createLocation(cu, { warehouseId: A.w1, code: 'R', name: 'R', idempotencyKey: key() }),
      'FORBIDDEN',
      'gudang di luar himpunan',
    );
    await rejectsCode(
      createLocation(cu, {
        warehouseId: randomUUID(),
        code: '!!',
        name: '',
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'gudang asing sebelum validasi',
    );
    await rejectsCode(
      createLocation(call(A, MANAGE), {
        warehouseId: B.w1,
        code: 'R',
        name: 'R',
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'gudang company lain',
    );
    await rejectsCode(
      updateWarehouse(call(A, MANAGE), {
        warehouseId: B.w1,
        name: 'x',
        expectedUpdatedAt: new Date().toISOString(),
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'update gudang company lain',
    );
    await rejectsCode(
      createLocation(call(A, []), {
        warehouseId: A.w1,
        code: 'R',
        name: 'R',
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'lokasi tanpa permission',
    );
  });

  it('WA-03: update gudang', async () => {
    const c = call(A, MANAGE);
    const transit = await whRow(A, A.transit);
    await rejectsCode(
      updateWarehouse(c, {
        warehouseId: A.transit,
        isSellable: true,
        expectedUpdatedAt: transit.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'IN_TRANSIT non-nama',
    );
    const renamed = await updateWarehouse(c, {
      warehouseId: A.transit,
      name: 'Transit',
      expectedUpdatedAt: transit.updated_at.toISOString(),
      idempotencyKey: key(),
    });
    assert.equal(renamed.name, 'Transit');
    const w1 = await whRow(A, A.w1);
    for (const change of [{ status: 'INACTIVE' }, { isSellable: false }]) {
      await rejectsCode(
        updateWarehouse(c, {
          warehouseId: A.w1,
          ...change,
          expectedUpdatedAt: w1.updated_at.toISOString(),
          idempotencyKey: key(),
        }),
        'INVALID_STATE_TRANSITION',
        `default ${JSON.stringify(change)}`,
      );
    }
    await rejectsCode(
      updateWarehouse(c, {
        warehouseId: A.w2,
        name: 'Basi',
        expectedUpdatedAt: '2000-01-01T00:00:00Z',
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'expectedUpdatedAt basi',
    );
    const w2 = await whRow(A, A.w2);
    await rejectsCode(
      updateWarehouse(c, {
        warehouseId: A.w2,
        branchId: randomUUID(),
        expectedUpdatedAt: w2.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'cabang asing',
    );
    // W2 bersaldo (fixture) → tidak dapat dinonaktifkan (trigger 0009).
    await rejectsCode(
      updateWarehouse(c, {
        warehouseId: A.w2,
        status: 'INACTIVE',
        expectedUpdatedAt: w2.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'bersaldo',
    );
    await assert.rejects(
      updateWarehouse(c, {
        warehouseId: A.w2,
        status: 'INACTIVE',
        expectedUpdatedAt: w2.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      /Gudang masih punya saldo atau reservasi aktif/,
    );
    const moved = await updateWarehouse(c, {
      warehouseId: A.w2,
      branchId: null,
      address: { kota: 'Bandung' },
      expectedUpdatedAt: w2.updated_at.toISOString(),
      idempotencyKey: key(),
    });
    assert.equal(moved.branchId, null);
    assert.deepEqual(moved.address, { kota: 'Bandung' });
  });

  it('WA-04: setDefault gudang', async () => {
    const co = B;
    const c = call(co, MANAGE);
    const w = await createWarehouse(c, {
      code: 'DEF-2',
      name: 'Calon default',
      idempotencyKey: key(),
    });
    const d = await setDefaultWarehouse(c, { warehouseId: w.id, idempotencyKey: key() });
    assert.equal(d.isDefault, true);
    assert.equal((await whRow(co, co.w1)).is_default, false, 'default lama dilepas');
    await rejectsCode(
      setDefaultWarehouse(c, { warehouseId: co.transit, idempotencyKey: key() }),
      'INVALID_STATE_TRANSITION',
      'IN_TRANSIT',
    );
    const w1 = await whRow(co, co.w1);
    // W1 B bersaldo; buat gudang kosong, nonaktifkan, lalu coba jadikan default.
    const e = await createWarehouse(c, { code: 'OFF', name: 'Nonaktif', idempotencyKey: key() });
    const off = await updateWarehouse(c, {
      warehouseId: e.id,
      status: 'INACTIVE',
      expectedUpdatedAt: e.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(off.status, 'INACTIVE');
    await rejectsCode(
      setDefaultWarehouse(c, { warehouseId: e.id, idempotencyKey: key() }),
      'INVALID_STATE_TRANSITION',
      'nonaktif',
    );
    const back = await setDefaultWarehouse(c, { warehouseId: w1.id, idempotencyKey: key() });
    assert.equal(back.isDefault, true);
  });

  it('WA-05: lokasi create/update/setDefault', async () => {
    const c = call(A, MANAGE);
    const sys = (await listLocations(c, { warehouseId: A.transit }))[0];
    await rejectsCode(
      updateLocation(c, {
        warehouseId: A.transit,
        locationId: sys.id,
        name: 'x',
        expectedUpdatedAt: new Date().toISOString(),
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'versi basi diperiksa sebelum aturan',
    );
    const sysRow = (
      await admin.query(`SELECT updated_at FROM warehouse_locations WHERE id = $1`, [sys.id])
    ).rows[0];
    await rejectsCode(
      updateLocation(c, {
        warehouseId: A.transit,
        locationId: sys.id,
        name: 'x',
        expectedUpdatedAt: sysRow.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'lokasi sistem',
    );
    await rejectsCode(
      createLocation(c, { warehouseId: A.transit, code: 'R', name: 'R', idempotencyKey: key() }),
      'INVALID_STATE_TRANSITION',
      'lokasi di IN_TRANSIT',
    );
    const main = (await listLocations(c, { warehouseId: A.w1 })).find((l) => l.isDefault);
    const mainRow = (
      await admin.query(`SELECT updated_at FROM warehouse_locations WHERE id = $1`, [main.id])
    ).rows[0];
    await rejectsCode(
      updateLocation(c, {
        warehouseId: A.w1,
        locationId: main.id,
        status: 'INACTIVE',
        expectedUpdatedAt: mainRow.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'default dinonaktifkan',
    );
    const l2 = await createLocation(c, {
      warehouseId: A.w1,
      code: 'L2',
      name: 'Lokasi 2',
      idempotencyKey: key(),
    });
    await rejectsCode(
      createLocation(c, { warehouseId: A.w1, code: 'l2', name: 'Dobel', idempotencyKey: key() }),
      'CONFLICT',
      'kode lokasi ganda',
    );
    const def = await setDefaultLocation(c, {
      warehouseId: A.w1,
      locationId: l2.id,
      idempotencyKey: key(),
    });
    assert.equal(def.isDefault, true);
    const after = await listLocations(c, { warehouseId: A.w1, includeInactive: true });
    assert.deepEqual(
      after.filter((l) => l.isDefault).map((l) => l.id),
      [l2.id],
    );
    // MAIN bersaldo (receipt fixture) → tidak dapat dinonaktifkan.
    const mainNow = (
      await admin.query(`SELECT updated_at FROM warehouse_locations WHERE id = $1`, [main.id])
    ).rows[0];
    await rejectsCode(
      updateLocation(c, {
        warehouseId: A.w1,
        locationId: main.id,
        status: 'INACTIVE',
        expectedUpdatedAt: mainNow.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'lokasi bersaldo',
    );
    const renamed = await updateLocation(c, {
      warehouseId: A.w1,
      locationId: l2.id,
      name: 'Rak depan',
      expectedUpdatedAt: def.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(renamed.name, 'Rak depan');
    await rejectsCode(
      updateLocation(c, {
        warehouseId: A.w1,
        locationId: 'bukan',
        expectedUpdatedAt: def.updatedAt,
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'locationId rusak',
    );
  });

  it('WA-06: tindak lanjut review #110', async () => {
    const c = call(A, MANAGE);
    const w = await createWarehouse(c, {
      code: 'W6',
      name: 'Gudang 6',
      branchId: A.branchId,
      address: { kota: 'Solo' },
      idempotencyKey: key(),
    });
    const kept = await updateWarehouse(c, {
      warehouseId: w.id,
      name: 'Gudang Enam',
      branchId: undefined,
      address: undefined,
      expectedUpdatedAt: w.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(kept.branchId, A.branchId, 'undefined tidak menghapus cabang');
    assert.deepEqual(kept.address, { kota: 'Solo' });
    for (const [input, what] of [
      [{ code: 'W7', name: 'X', address: new Date() }, 'address Date'],
      [{ code: 'ß', name: 'X' }, 'kode non-ASCII'],
      [{ code: 'W8', name: 'a\u0000b' }, 'nama NUL'],
      [{ code: 'W9', name: 'X', address: { a: 'x\u0000y' } }, 'address NUL'],
    ]) {
      await rejectsCode(
        createWarehouse(c, { ...input, idempotencyKey: key() }),
        'VALIDATION_FAILED',
        what,
      );
    }

    // Assignment BRANCH: lokasi gudang cabangnya (W6), bukan W1.
    const ub = await makeUser();
    await assign(A, ub, ['inventory.warehouse.manage@BRANCH'], 'BRANCH', { branchId: A.branchId });
    const loc = await createLocation(call(A, [], ub), {
      warehouseId: w.id,
      code: 'B1',
      name: 'Rak cabang',
      idempotencyKey: key(),
    });
    assert.equal(loc.warehouseId, w.id);
    await rejectsCode(
      createLocation(call(A, [], ub), {
        warehouseId: A.w1,
        code: 'B2',
        name: 'x',
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'BRANCH di luar cabang',
    );
    // Grant @WAREHOUSE lewat assignment COMPANY: tidak menunjuk gudang (#102).
    const uw = await makeUser();
    await assign(A, uw, ['inventory.warehouse.manage@WAREHOUSE'], 'COMPANY');
    await rejectsCode(
      createLocation(call(A, ['inventory.warehouse.manage@WAREHOUSE'], uw), {
        warehouseId: A.w1,
        code: 'Z',
        name: 'z',
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      '@WAREHOUSE via COMPANY',
    );

    // Gudang non-default bereservasi tidak dapat dibuat non-sellable.
    await receipt(A, w.id, A.skus[0], '5', '50');
    await unit(A, (tx, scope) =>
      reserve(tx, scope, {
        sourceType: 'ORDER_LINE',
        lines: [{ sourceId: randomUUID(), skuId: A.skus[0], warehouseId: w.id, qty: '1' }],
      }),
    );
    const cur = await whRow(A, w.id);
    await rejectsCode(
      updateWarehouse(c, {
        warehouseId: w.id,
        isSellable: false,
        expectedUpdatedAt: cur.updated_at.toISOString(),
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'bereservasi non-sellable',
    );

    // setDefault konkuren: semua berhasil, tepat satu default di akhir.
    const cands = [];
    for (const code of ['K1', 'K2', 'K3']) {
      cands.push(
        await createWarehouse(call(B, MANAGE), { code, name: code, idempotencyKey: key() }),
      );
    }
    const results = await Promise.allSettled(
      [...cands, ...cands].map((x) =>
        setDefaultWarehouse(call(B, MANAGE), { warehouseId: x.id, idempotencyKey: key() }),
      ),
    );
    assert.deepEqual(
      results.filter((r) => r.status === 'rejected').map((r) => r.reason.code),
      [],
    );
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM warehouses WHERE company_id = $1 AND is_default`,
      [B.companyId],
    );
    assert.equal(rows[0].n, 1);
  });
});
