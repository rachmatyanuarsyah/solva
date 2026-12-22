/**
 * R1a S3a — migration 0009 (Inventory inti).
 *
 * Membuktikan kontrak docs/contracts/r1a/04-erd-inventory.md §11 LANGSUNG di
 * PostgreSQL:
 *   AT-INV-01  inventory_cost_balances tanpa kolom quantity.
 *   AT-INV-03  UPDATE/DELETE pada 4 tabel ledger ditolak, dari app_rw maupun superuser.
 *   AT-WH-01   Tepat satu IN_TRANSIT per company; tipe tetap; IN_TRANSIT tidak sellable/default/beralamat.
 *   AT-WH-02   Satu gudang default per company; default wajib sellable dan ACTIVE.
 *   AT-WH-03   Gudang/lokasi bersaldo atau bereservasi tidak dapat dinonaktifkan;
 *              is_sellable → false dengan reservasi aktif ditolak.
 *   AT-WH-04   Lokasi milik gudang lain ditolak FK komposit (movement, detail).
 *   AT-WH-05   → tests/0009_backfill.test.mjs (DB sekali pakai berisi company).
 *   AT-WH-08   role_assignments scope WAREHOUSE ke gudang company/tenant lain ditolak FK.
 *   AT-WH-11*  Tepat satu lokasi default ACTIVE per gudang saat commit (bagian database).
 *   AT-RSV-01  Reservasi pada IN_TRANSIT, non-sellable, INACTIVE ditolak.
 *   AT-RSV-02  reserved > on-hand, saldo negatif, remaining < 0 ditolak.
 *   AT-RSV-03  Satu reservasi ACTIVE per sumber + gudang; setelah CLOSED boleh baru.
 *   AT-SKU-01  track_inventory/base_uom_id SKU bermovement tidak dapat diubah.
 *   AT-MOV-01  Satu posting: SKU sama di dua lokasi, arah sama, diterima (DEF-R1A-16).
 *   AT-POST-08 Commit posting tanpa gl link ditolak (inventory_posting_gl_required).
 *   AT-POST-09 Satu posting asal hanya punya satu reversal (migration 0010,
 *              inventory_postings_reversal_uq).
 *   AT-INV-RLS RLS: tenant/company lain tidak terlihat dan tidak dapat ditulis.
 *
 * Prasyarat: bootstrap-roles + migration 0001…0013 (sejak 0013 posting wajib menunjuk
 * periode nyata: fixture memanggil accounting_provision_company).
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0009_inventory_core.test.mjs
 *
 * Fixture dasar di-commit di `before` (id berawalan …c09…, ON CONFLICT DO NOTHING);
 * setiap uji berjalan di transaksi yang di-ROLLBACK, kecuali uji constraint
 * deferred yang sengaja memicu COMMIT gagal (yang juga tidak meninggalkan baris).
 */
import process from 'node:process';
import console from 'node:console';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

let db;
const q = (sql, params) => db.query(sql, params);

const id = (n) => `01900000-0000-7000-8000-000000c09${String(n).padStart(3, '0')}`;
const PLAN = id(1);
const TENANT_A = id(2);
const TENANT_B = id(3);
const CO_A1 = id(4);
const CO_A2 = id(5);
const CO_B1 = id(6);
const ACTOR = id(7);
const UOM = { [CO_A1]: id(10), [CO_A2]: id(11), [CO_B1]: id(12) };
const UOM_A1_BOX = id(13);
const PROD = { [CO_A1]: id(20), [CO_A2]: id(21), [CO_B1]: id(22) };
const SKU = { [CO_A1]: id(30), [CO_A2]: id(31), [CO_B1]: id(32) };
const SKU_A1_LOCKED = id(33);
const WH = { [CO_A1]: id(40), [CO_A2]: id(41), [CO_B1]: id(42) };
const WH_A1_SECOND = id(43);
const WH_A1_TRANSIT = id(44);
const LOC = { [CO_A1]: id(50), [CO_A2]: id(51), [CO_B1]: id(52) };
const LOC_A1_SECOND = id(53);
const LOC_A1_W2 = id(54);
const LOC_A1_TRANSIT = id(55);
const TENANTS = [
  [TENANT_A, CO_A1],
  [TENANT_A, CO_A2],
  [TENANT_B, CO_B1],
];
const tenantOf = (co) => (co === CO_B1 ? TENANT_B : TENANT_A);

let seq = 100;
const nextId = () => id(seq++);

const PERIOD = {};

before(async () => {
  db = new Client({ connectionString: url });
  await db.connect();
  await q('BEGIN');
  await q(
    `INSERT INTO plans (id, code, name) VALUES ($1, 'C09', 'S3a fixture') ON CONFLICT (id) DO NOTHING`,
    [PLAN],
  );
  for (const [t, slug] of [
    [TENANT_A, 'c09-a'],
    [TENANT_B, 'c09-b'],
  ]) {
    await q(
      `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [t, slug, PLAN],
    );
  }
  for (const [tenant, co] of TENANTS) {
    await q(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4) ON CONFLICT (id) DO NOTHING`,
      [co, tenant, `PT C09 ${co.slice(-3)}`, ACTOR],
    );
    await q(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, 'PCS', 'PCS', $4) ON CONFLICT (id) DO NOTHING`,
      [UOM[co], tenant, co, ACTOR],
    );
    await q(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by)
       VALUES ($1, $2, $3, 'Kopi', 'kopi', $4) ON CONFLICT (id) DO NOTHING`,
      [PROD[co], tenant, co, ACTOR],
    );
    await q(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
       VALUES ($1, $2, $3, $4, 'KOPI-250', 'Kopi 250', $5, $6) ON CONFLICT (id) DO NOTHING`,
      [SKU[co], tenant, co, PROD[co], UOM[co], ACTOR],
    );
    // S3b (0013): posting wajib menunjuk periode akuntansi nyata (FK komposit).
    await q(`SELECT accounting_provision_company($1, $2, $3)`, [tenant, co, ACTOR]);
    const { rows: per } = await q(
      `SELECT id FROM accounting_periods
        WHERE tenant_id = $1 AND company_id = $2 AND start_date <= current_date
        ORDER BY start_date DESC LIMIT 1`,
      [tenant, co],
    );
    PERIOD[co] = per[0].id;
    await insertWarehouse(WH[co], tenant, co, 'C09-W1', { isDefault: true, ifMissing: true });
    await insertLocation(LOC[co], tenant, co, WH[co], 'MAIN', { isDefault: true, ifMissing: true });
  }
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'BOX', 'BOX', $4) ON CONFLICT (id) DO NOTHING`,
    [UOM_A1_BOX, TENANT_A, CO_A1, ACTOR],
  );
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'KOPI-LOCK', 'Kopi lock', $5, $6) ON CONFLICT (id) DO NOTHING`,
    [SKU_A1_LOCKED, TENANT_A, CO_A1, PROD[CO_A1], UOM[CO_A1], ACTOR],
  );
  await insertWarehouse(WH_A1_SECOND, TENANT_A, CO_A1, 'C09-W2', { ifMissing: true });
  await insertLocation(LOC_A1_W2, TENANT_A, CO_A1, WH_A1_SECOND, 'MAIN', {
    isDefault: true,
    ifMissing: true,
  });
  await insertLocation(LOC_A1_SECOND, TENANT_A, CO_A1, WH[CO_A1], 'RAK-2', { ifMissing: true });
  await q('COMMIT');
});

after(async () => {
  await db?.end().catch(() => {});
});

async function insertWarehouse(whId, tenant, co, code, opts = {}) {
  const type = opts.type ?? 'PHYSICAL';
  await q(
    `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
                             is_default, status, address, created_by)
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10)
     ${opts.ifMissing ? 'ON CONFLICT (id) DO NOTHING' : ''}`,
    [
      whId,
      tenant,
      co,
      code,
      type,
      opts.isSellable ?? type === 'PHYSICAL',
      opts.isDefault ?? false,
      opts.status ?? 'ACTIVE',
      opts.address ?? null,
      ACTOR,
    ],
  );
}

async function insertLocation(locId, tenant, co, whId, code, opts = {}) {
  await q(
    `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
                                      is_default, is_system, created_by)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8)
     ${opts.ifMissing ? 'ON CONFLICT (id) DO NOTHING' : ''}`,
    [locId, tenant, co, whId, code, opts.isDefault ?? false, opts.isSystem ?? false, ACTOR],
  );
}

/**
 * Company sekali pakai di dalam transaksi uji (di-ROLLBACK): tidak terpengaruh
 * backfill 0009 bila migration dijalankan ulang di DB persisten.
 */
async function freshCompany(tenant) {
  const co = nextId();
  const uom = nextId();
  const prod = nextId();
  const sku = nextId();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [co, tenant, `PT C09 F${co.slice(-4)}`, ACTOR],
  );
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [uom, tenant, co, ACTOR],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by) VALUES ($1, $2, $3, 'X', 'x', $4)`,
    [prod, tenant, co, ACTOR],
  );
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, created_by)
     VALUES ($1, $2, $3, $4, 'X-1', 'X', $5, $6)`,
    [sku, tenant, co, prod, uom, ACTOR],
  );
  await q(`SELECT accounting_provision_company($1, $2, $3)`, [tenant, co, ACTOR]);
  const { rows: per } = await q(
    `SELECT id FROM accounting_periods
      WHERE tenant_id = $1 AND company_id = $2 AND start_date <= current_date
      ORDER BY start_date DESC LIMIT 1`,
    [tenant, co],
  );
  PERIOD[co] = per[0].id;
  return { co, sku };
}

/** Transaksi yang selalu ROLLBACK. */
async function inTx(fn) {
  await q('BEGIN');
  try {
    return await fn();
  } finally {
    await q('ROLLBACK');
  }
}

/** Jalankan sebagai app_rw dengan konteks, di dalam transaksi yang sudah dibuka. */
async function asApp(ctx) {
  await q('SET LOCAL ROLE app_rw');
  if (ctx.tenant) await q(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
  if (ctx.company) await q(`SELECT set_config('app.company_id', $1, true)`, [ctx.company]);
}

/** Ditolak dengan SQLSTATE (dan constraint bila diberikan). */
async function rejects(promise, code, message, constraint) {
  await assert.rejects(
    promise,
    (err) => {
      assert.equal(
        err.code,
        code,
        `${message}: SQLSTATE ${code} diharapkan, dapat ${err.code} (${err.message})`,
      );
      if (constraint) {
        assert.equal(
          err.constraint,
          constraint,
          `${message}: constraint ${err.constraint} (${err.message})`,
        );
      }
      return true;
    },
    message,
  );
}

/** Ditolak di dalam SAVEPOINT agar transaksi uji dapat lanjut. */
async function rejectsSp(fn, code, message, constraint) {
  await q('SAVEPOINT sp');
  try {
    await rejects(fn(), code, message, constraint);
  } finally {
    await q('ROLLBACK TO SAVEPOINT sp');
  }
}

/** Posting minimal: header + gl link + movement + saldo. Dipanggil di dalam transaksi. */
async function seedPosting(co, opts = {}) {
  const tenant = tenantOf(co);
  const postingId = nextId();
  const whId = opts.warehouseId ?? WH[co];
  const locId = opts.locationId ?? LOC[co];
  const skuId = opts.skuId ?? SKU[co];
  const qty = opts.qty ?? '10';
  await q(
    `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
       idempotency_key, request_hash, occurred_at, document_date, effective_period_id, created_by, correlation_id)
     VALUES ($1::uuid, $2, $3, 'ADJUSTMENT', 'TEST', $1::uuid, $1::text, repeat('a', 64), now(), current_date, $4, $5, $1::uuid)`,
    [postingId, tenant, co, PERIOD[co], ACTOR],
  );
  if (opts.glLink !== false) {
    await q(
      `INSERT INTO inventory_posting_gl_links (id, tenant_id, company_id, inventory_posting_id,
         posting_purpose, skip_reason, created_by)
       VALUES ($1, $2, $3, $4, 'P-12', 'NO_GL_IMPACT', $5)`,
      [nextId(), tenant, co, postingId, ACTOR],
    );
  }
  const movementId = nextId();
  await q(
    `INSERT INTO inventory_movements (id, tenant_id, company_id, inventory_posting_id, warehouse_id,
       location_id, sku_id, movement_type, quantity_delta, source_type, source_id, document_date,
       created_by, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'ADJUSTMENT_IN', $8, 'TEST', $4, current_date, $9, $4)`,
    [movementId, tenant, co, postingId, whId, locId, skuId, qty, ACTOR],
  );
  await q(
    `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id, quantity_on_hand)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, company_id, warehouse_id, sku_id)
       DO UPDATE SET quantity_on_hand = inventory_balances.quantity_on_hand + EXCLUDED.quantity_on_hand`,
    [nextId(), tenant, co, whId, skuId, qty],
  );
  await q(
    `INSERT INTO inventory_balance_details (id, tenant_id, company_id, warehouse_id, location_id, sku_id, quantity_on_hand)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT ON CONSTRAINT inventory_balance_details_grain_uq
       DO UPDATE SET quantity_on_hand = inventory_balance_details.quantity_on_hand + EXCLUDED.quantity_on_hand`,
    [nextId(), tenant, co, whId, locId, skuId, qty],
  );
  return { postingId, movementId };
}

async function insertReservation(co, opts = {}) {
  const resId = opts.id ?? nextId();
  await q(
    `INSERT INTO inventory_reservations (id, tenant_id, company_id, warehouse_id, sku_id, source_type,
       source_id, quantity, created_by)
     VALUES ($1, $2, $3, $4, $5, 'ORDER_LINE', $6, $7, $8)`,
    [
      resId,
      tenantOf(co),
      co,
      opts.warehouseId ?? WH[co],
      SKU[co],
      opts.sourceId ?? nextId(),
      opts.qty ?? '1',
      ACTOR,
    ],
  );
  return resId;
}

// ---------------------------------------------------------------------------
test('AT-INV-01: inventory_cost_balances tanpa kolom quantity', async () => {
  const { rows } = await q(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'inventory_cost_balances' AND column_name LIKE 'quantity%'`,
  );
  assert.deepEqual(rows, []);
});

test('AT-INV-03: UPDATE/DELETE ledger ditolak dari app_rw dan superuser', async () => {
  for (const asRole of ['superuser', 'app_rw']) {
    await inTx(async () => {
      const { postingId, movementId } = await seedPosting(CO_A1);
      await q(
        `INSERT INTO inventory_cost_ledger (tenant_id, company_id, warehouse_id, sku_id, inventory_posting_id,
           inventory_movement_id, quantity_delta, value_delta, balance_quantity_after, balance_value_after,
           average_cost_after, transaction_type, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 10, 1000, 10, 1000, 100, 'ADJUSTMENT', $7)`,
        [TENANT_A, CO_A1, WH[CO_A1], SKU[CO_A1], postingId, movementId, ACTOR],
      );
      if (asRole === 'app_rw') await asApp({ tenant: TENANT_A, company: CO_A1 });
      for (const [table, where] of [
        ['inventory_postings', `id = '${postingId}'`],
        ['inventory_movements', `id = '${movementId}'`],
        ['inventory_cost_ledger', `inventory_posting_id = '${postingId}'`],
        ['inventory_posting_gl_links', `inventory_posting_id = '${postingId}'`],
      ]) {
        const expected = asRole === 'app_rw' ? '42501' : '23514';
        const constraint = asRole === 'app_rw' ? undefined : 'inventory_append_only';
        await rejectsSp(
          () => q(`UPDATE ${table} SET created_by = created_by WHERE ${where}`),
          expected,
          `${asRole} UPDATE ${table}`,
          constraint,
        );
        await rejectsSp(
          () => q(`DELETE FROM ${table} WHERE ${where}`),
          expected,
          `${asRole} DELETE ${table}`,
          constraint,
        );
      }
    });
  }
});

test('AT-WH-01: IN_TRANSIT tunggal, tipe tetap, tidak sellable/default/beralamat', async () => {
  await inTx(async () => {
    const { co } = await freshCompany(TENANT_A);
    await insertWarehouse(WH_A1_TRANSIT, TENANT_A, co, 'C09-IT', { type: 'IN_TRANSIT' });
    await insertLocation(LOC_A1_TRANSIT, TENANT_A, co, WH_A1_TRANSIT, 'IN-TRANSIT', {
      isDefault: true,
      isSystem: true,
    });
    await rejectsSp(
      () => insertWarehouse(nextId(), TENANT_A, co, 'C09-IT2', { type: 'IN_TRANSIT' }),
      '23505',
      'IN_TRANSIT kedua',
    );
    for (const [opts, label] of [
      [{ isSellable: true }, 'SELL'],
      [{ isDefault: true, isSellable: true }, 'DEF'],
      [{ address: { kota: 'Bandung' } }, 'ADDR'],
    ]) {
      await rejectsSp(
        () =>
          insertWarehouse(nextId(), TENANT_A, co, `C09-X${label}`, { type: 'IN_TRANSIT', ...opts }),
        '23514',
        `IN_TRANSIT ${label}`,
        'warehouses_in_transit_ck',
      );
    }
    await rejectsSp(
      () => q(`UPDATE warehouses SET warehouse_type = 'IN_TRANSIT' WHERE id = $1`, [WH_A1_SECOND]),
      '23514',
      'ubah tipe gudang',
      'warehouse_type_immutable',
    );
    await rejectsSp(
      () => q(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [WH_A1_TRANSIT]),
      '23514',
      'nonaktifkan IN_TRANSIT',
      'warehouse_in_transit_locked',
    );
    // Lokasi sistem: tetap; hanya untuk IN_TRANSIT; IN_TRANSIT hanya punya lokasi sistem.
    await rejectsSp(
      () => q(`UPDATE warehouse_locations SET name = 'X' WHERE id = $1`, [LOC_A1_TRANSIT]),
      '23514',
      'ubah lokasi sistem',
      'location_system_locked',
    );
    await rejectsSp(
      () => insertLocation(nextId(), TENANT_A, co, WH_A1_TRANSIT, 'RAK-X'),
      '23514',
      'lokasi non-sistem di IN_TRANSIT',
      'location_system_locked',
    );
    await rejectsSp(
      () => insertLocation(nextId(), TENANT_A, CO_A1, WH[CO_A1], 'SYS-X', { isSystem: true }),
      '23514',
      'lokasi sistem di gudang fisik',
      'location_system_locked',
    );
    await q(`UPDATE warehouses SET name = 'Transit' WHERE id = $1`, [WH_A1_TRANSIT]);
  });
});

test('AT-WH-02: satu default per company; default wajib sellable dan ACTIVE', async () => {
  await inTx(async () => {
    await rejectsSp(
      () => q(`UPDATE warehouses SET is_default = true WHERE id = $1`, [WH_A1_SECOND]),
      '23505',
      'dua default',
    );
    await rejectsSp(
      () =>
        insertWarehouse(nextId(), TENANT_A, CO_A1, 'C09-ND', {
          isDefault: true,
          isSellable: false,
        }),
      '23514',
      'default non-sellable',
      'warehouses_default_ck',
    );
    // Pindah default: lepas lama dulu, lalu set baru.
    await q(`UPDATE warehouses SET is_default = false WHERE id = $1`, [WH[CO_A1]]);
    await q(`UPDATE warehouses SET is_default = true WHERE id = $1`, [WH_A1_SECOND]);
  });
});

test('AT-WH-03: gudang/lokasi bersaldo atau bereservasi tidak dapat dinonaktifkan', async () => {
  await inTx(async () => {
    await seedPosting(CO_A1, { warehouseId: WH_A1_SECOND, locationId: LOC_A1_W2 });
    await rejectsSp(
      () => q(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [WH_A1_SECOND]),
      '23514',
      'nonaktifkan gudang bersaldo',
      'warehouse_inactive_with_stock',
    );
    await rejectsSp(
      () =>
        q(`UPDATE warehouse_locations SET status = 'INACTIVE', is_default = false WHERE id = $1`, [
          LOC_A1_W2,
        ]),
      '23514',
      'nonaktifkan lokasi bersaldo',
      'location_inactive_with_stock',
    );
  });
  await inTx(async () => {
    await seedPosting(CO_A1, { warehouseId: WH_A1_SECOND, locationId: LOC_A1_W2 });
    await insertReservation(CO_A1, { warehouseId: WH_A1_SECOND });
    await rejectsSp(
      () => q(`UPDATE warehouses SET is_sellable = false WHERE id = $1`, [WH_A1_SECOND]),
      '23514',
      'non-sellable dengan reservasi aktif',
      'warehouse_unsellable_with_reservations',
    );
  });
  await inTx(async () => {
    // Cabang reservasi: proyeksi saldo dibuat nol (simulasi), reservasi ACTIVE tetap menahan.
    await seedPosting(CO_A1, { warehouseId: WH_A1_SECOND, locationId: LOC_A1_W2 });
    await insertReservation(CO_A1, { warehouseId: WH_A1_SECOND });
    await q(
      `UPDATE inventory_balances SET quantity_reserved = 0, quantity_on_hand = 0 WHERE warehouse_id = $1`,
      [WH_A1_SECOND],
    );
    await rejectsSp(
      () => q(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [WH_A1_SECOND]),
      '23514',
      'nonaktifkan gudang bereservasi',
      'warehouse_inactive_with_stock',
    );
  });
  await inTx(async () => {
    // Tanpa saldo dan reservasi: boleh dinonaktifkan.
    await q(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [WH_A1_SECOND]);
  });
});

test('AT-WH-04: lokasi milik gudang lain ditolak FK komposit', async () => {
  await inTx(async () => {
    // Movement: trigger BEFORE INSERT tidak menemukan lokasi itu di gudang ini lebih
    // dulu (status NULL ≠ ACTIVE); FK komposit tetap ada sebagai lapisan kedua dan
    // dibuktikan langsung pada inventory_balance_details di bawah.
    await rejectsSp(
      () => seedPosting(CO_A1, { warehouseId: WH[CO_A1], locationId: LOC_A1_W2 }),
      '23514',
      'movement dengan lokasi gudang lain',
      'inventory_movement_target_active',
    );
    const { rows: fk } = await q(
      `SELECT 1 FROM pg_constraint WHERE conname = 'inventory_movements_location_fk' AND contype = 'f'`,
    );
    assert.equal(fk.length, 1, 'FK komposit lokasi movement ada');
    await rejectsSp(
      () =>
        q(
          `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [nextId(), TENANT_A, CO_A1, WH[CO_A2], SKU[CO_A1]],
        ),
      '23503',
      'saldo dengan gudang company lain',
    );
    await seedPosting(CO_A1);
    await rejectsSp(
      () =>
        q(
          `INSERT INTO inventory_balance_details (id, tenant_id, company_id, warehouse_id, location_id, sku_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [nextId(), TENANT_A, CO_A1, WH[CO_A1], LOC_A1_W2, SKU[CO_A1]],
        ),
      '23503',
      'detail dengan lokasi gudang lain',
      'inventory_balance_details_location_fk',
    );
  });
});

test('AT-WH-08: role_assignments WAREHOUSE ke gudang company/tenant lain ditolak FK', async () => {
  await inTx(async () => {
    const role = nextId();
    await q(
      `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
       VALUES ($1, $2, 'C09_WH', 'C09', false, false, $3)`,
      [role, TENANT_A, ACTOR],
    );
    await q(
      `INSERT INTO users (id, email_normalized, display_name, status)
       VALUES ($1, 'c09@example.test', 'C09', 'ACTIVE') ON CONFLICT DO NOTHING`,
      [ACTOR],
    );
    const assign = (wh, co) =>
      q(
        `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, warehouse_id, created_by)
         VALUES ($1, $2, $3, $4, $5, 'WAREHOUSE', $6, $4)`,
        [nextId(), TENANT_A, co, ACTOR, role, wh],
      );
    await rejectsSp(
      () => assign(WH[CO_A2], CO_A1),
      '23503',
      'gudang company lain',
      'role_assignments_warehouse_fk',
    );
    await rejectsSp(
      () => assign(WH[CO_B1], CO_A1),
      '23503',
      'gudang tenant lain',
      'role_assignments_warehouse_fk',
    );
  });
});

test('AT-WH-11 (database): commit tanpa tepat satu lokasi default ACTIVE ditolak', async () => {
  // Gudang tanpa lokasi.
  await q('BEGIN');
  await insertWarehouse(nextId(), TENANT_A, CO_A2, 'C09-NOLOC');
  await rejects(q('COMMIT'), '23514', 'gudang tanpa lokasi default', 'location_default_required');
  // Melepas default tanpa pengganti.
  await q('BEGIN');
  await q(`UPDATE warehouse_locations SET is_default = false WHERE id = $1`, [LOC_A1_W2]);
  await rejects(q('COMMIT'), '23514', 'lepas default tanpa pengganti', 'location_default_required');
  // Pindah default dalam dua statement: diterima (lalu dikembalikan).
  await inTx(async () => {
    await q(`UPDATE warehouse_locations SET is_default = false WHERE id = $1`, [LOC[CO_A1]]);
    await q(`UPDATE warehouse_locations SET is_default = true WHERE id = $1`, [LOC_A1_SECOND]);
    await q('SET CONSTRAINTS location_default_required IMMEDIATE');
  });
});

test('AT-RSV-01: reservasi pada IN_TRANSIT, non-sellable, atau INACTIVE ditolak', async () => {
  await inTx(async () => {
    const { co, sku } = await freshCompany(TENANT_B);
    const transit = nextId();
    await insertWarehouse(transit, TENANT_B, co, 'C09-TRX', { type: 'IN_TRANSIT' });
    await insertLocation(nextId(), TENANT_B, co, transit, 'IN-TRANSIT', {
      isDefault: true,
      isSystem: true,
    });
    const unsellable = nextId();
    await insertWarehouse(unsellable, TENANT_B, co, 'C09-QRT', { isSellable: false });
    await insertLocation(nextId(), TENANT_B, co, unsellable, 'MAIN', { isDefault: true });
    const inactive = nextId();
    await insertWarehouse(inactive, TENANT_B, co, 'C09-OFF', { status: 'INACTIVE' });
    await insertLocation(nextId(), TENANT_B, co, inactive, 'MAIN', { isDefault: true });
    for (const wh of [transit, unsellable, inactive]) {
      await q(
        `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id, quantity_on_hand)
         VALUES ($1, $2, $3, $4, $5, 5)`,
        [nextId(), TENANT_B, co, wh, sku],
      );
      const resId = nextId();
      await rejectsSp(
        () =>
          q(
            `INSERT INTO inventory_reservations (id, tenant_id, company_id, warehouse_id, sku_id, source_type,
               source_id, quantity, created_by)
             VALUES ($1, $2, $3, $4, $5, 'ORDER_LINE', $1, 1, $6)`,
            [resId, TENANT_B, co, wh, sku, ACTOR],
          ),
        '23514',
        `reservasi di ${wh}`,
        'inventory_reservation_warehouse',
      );
    }
    await rejectsSp(
      () =>
        q(`UPDATE inventory_balances SET quantity_reserved = 1 WHERE warehouse_id = $1`, [transit]),
      '23514',
      'reserved di IN_TRANSIT',
      'inventory_in_transit_reserved',
    );
  });
});

test('AT-RSV-02: reserved > on-hand, saldo negatif, remaining < 0 ditolak', async () => {
  await inTx(async () => {
    await seedPosting(CO_A1, { qty: '3' });
    await rejectsSp(
      () =>
        q(
          `UPDATE inventory_balances SET quantity_reserved = 4 WHERE warehouse_id = $1 AND sku_id = $2`,
          [WH[CO_A1], SKU[CO_A1]],
        ),
      '23514',
      'reserved > on-hand',
      'inventory_balances_reserved_ck',
    );
    await rejectsSp(
      () =>
        q(
          `UPDATE inventory_balances SET quantity_on_hand = -1 WHERE warehouse_id = $1 AND sku_id = $2`,
          [WH[CO_A1], SKU[CO_A1]],
        ),
      '23514',
      'on-hand negatif',
      'inventory_balances_on_hand_ck',
    );
    const res = await insertReservation(CO_A1, { qty: '2' });
    await rejectsSp(
      () => q(`UPDATE inventory_reservations SET quantity_consumed = 3 WHERE id = $1`, [res]),
      '23514',
      'remaining < 0',
      'inventory_reservations_qty_ck',
    );
    await rejectsSp(
      () => q(`UPDATE inventory_reservations SET quantity_released = 2 WHERE id = $1`, [res]),
      '23514',
      'remaining 0 tetapi ACTIVE',
      'inventory_reservations_status_ck',
    );
    await rejectsSp(
      () => q(`UPDATE inventory_reservations SET quantity = 5 WHERE id = $1`, [res]),
      '23514',
      'ubah quantity reservasi',
      'inventory_reservation_immutable',
    );
  });
});

test('AT-RSV-03: satu reservasi ACTIVE per sumber + gudang; setelah CLOSED boleh baru', async () => {
  await inTx(async () => {
    await seedPosting(CO_A1, { qty: '5' });
    const source = nextId();
    const first = await insertReservation(CO_A1, { sourceId: source });
    await rejectsSp(
      () => insertReservation(CO_A1, { sourceId: source }),
      '23505',
      'reservasi ganda',
    );
    await q(
      `UPDATE inventory_reservations SET quantity_released = 1, status = 'CLOSED' WHERE id = $1`,
      [first],
    );
    await insertReservation(CO_A1, { sourceId: source });
    await rejectsSp(
      () => q(`UPDATE inventory_reservations SET status = 'ACTIVE' WHERE id = $1`, [first]),
      '23514',
      'buka ulang reservasi CLOSED',
    );
  });
});

test('AT-SKU-01: track_inventory/base_uom_id SKU bermovement tidak dapat diubah', async () => {
  await inTx(async () => {
    await q(`UPDATE skus SET track_inventory = false WHERE id = $1`, [SKU_A1_LOCKED]);
    await q(`UPDATE skus SET track_inventory = true WHERE id = $1`, [SKU_A1_LOCKED]);
    await seedPosting(CO_A1, { skuId: SKU_A1_LOCKED });
    await rejectsSp(
      () => q(`UPDATE skus SET track_inventory = false WHERE id = $1`, [SKU_A1_LOCKED]),
      '23514',
      'track_inventory',
      'sku_inventory_fields_locked',
    );
    await rejectsSp(
      () => q(`UPDATE skus SET base_uom_id = $2 WHERE id = $1`, [SKU_A1_LOCKED, UOM_A1_BOX]),
      '23514',
      'base_uom_id',
      'sku_inventory_fields_locked',
    );
    await q(`UPDATE skus SET name = 'Kopi lock baru' WHERE id = $1`, [SKU_A1_LOCKED]);
  });
});

test('AT-MOV-01: SKU sama di dua lokasi, arah sama, dalam satu posting diterima', async () => {
  await inTx(async () => {
    const { postingId } = await seedPosting(CO_A1);
    await q(
      `INSERT INTO inventory_movements (id, tenant_id, company_id, inventory_posting_id, warehouse_id,
         location_id, sku_id, movement_type, quantity_delta, source_type, source_id, document_date,
         created_by, correlation_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ADJUSTMENT_IN', 2, 'TEST', $4, current_date, $8, $4)`,
      [nextId(), TENANT_A, CO_A1, postingId, WH[CO_A1], LOC_A1_SECOND, SKU[CO_A1], ACTOR],
    );
    await rejectsSp(
      () =>
        q(
          `INSERT INTO inventory_movements (id, tenant_id, company_id, inventory_posting_id, warehouse_id,
             location_id, sku_id, movement_type, quantity_delta, source_type, source_id, document_date,
             created_by, correlation_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'ADJUSTMENT_IN', 2, 'TEST', $4, current_date, $8, $4)`,
          [nextId(), TENANT_A, CO_A1, postingId, WH[CO_A1], LOC_A1_SECOND, SKU[CO_A1], ACTOR],
        ),
      '23505',
      'movement ganda di lokasi sama',
    );
  });
});

test('AT-MOV-02: movement ke gudang/lokasi INACTIVE, SKU tanpa tracking, IN_TRANSIT, arah salah ditolak', async () => {
  await inTx(async () => {
    await q(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [WH_A1_SECOND]);
    await rejectsSp(
      () => seedPosting(CO_A1, { warehouseId: WH_A1_SECOND, locationId: LOC_A1_W2 }),
      '23514',
      'movement ke gudang INACTIVE',
      'inventory_movement_target_active',
    );
    await q(`UPDATE warehouse_locations SET status = 'INACTIVE' WHERE id = $1`, [LOC_A1_SECOND]);
    await rejectsSp(
      () => seedPosting(CO_A1, { locationId: LOC_A1_SECOND }),
      '23514',
      'movement ke lokasi INACTIVE',
      'inventory_movement_target_active',
    );
    await q(`UPDATE skus SET track_inventory = false WHERE id = $1`, [SKU_A1_LOCKED]);
    await rejectsSp(
      () => seedPosting(CO_A1, { skuId: SKU_A1_LOCKED }),
      '23514',
      'movement SKU tanpa tracking',
      'inventory_movement_sku_tracked',
    );
  });
  await inTx(async () => {
    const { postingId } = await seedPosting(CO_A1);
    const mov = (co, type, qty, extra = {}) =>
      q(
        `INSERT INTO inventory_movements (id, tenant_id, company_id, inventory_posting_id, warehouse_id,
           location_id, sku_id, movement_type, quantity_delta, source_type, source_id, document_date,
           created_by, correlation_id, lot_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'TEST', $4, current_date, $10, $4, $11)`,
        [
          nextId(),
          extra.tenant ?? TENANT_A,
          co,
          extra.posting ?? postingId,
          extra.wh ?? WH[CO_A1],
          extra.loc ?? LOC[CO_A1],
          extra.sku ?? SKU[CO_A1],
          type,
          qty,
          ACTOR,
          extra.lot ?? null,
        ],
      );
    await rejectsSp(
      () => mov(CO_A1, 'ADJUSTMENT_OUT', '5'),
      '23514',
      'OUT positif',
      'inventory_movements_sign_ck',
    );
    await rejectsSp(
      () => mov(CO_A1, 'RECEIPT_IN', '-5'),
      '23514',
      'IN negatif',
      'inventory_movements_sign_ck',
    );
    await rejectsSp(
      () => mov(CO_A1, 'ADJUSTMENT_IN', '1', { lot: nextId() }),
      '23514',
      'lot_id di R1a',
      'inventory_movements_r1a_null_ck',
    );
    // IN_TRANSIT: movement biasa ditolak trigger (jenis + stock_transfer_id).
    const { co, sku } = await freshCompany(TENANT_A);
    const transit = nextId();
    const transitLoc = nextId();
    await insertWarehouse(transit, TENANT_A, co, 'C09-TR2', { type: 'IN_TRANSIT' });
    await insertLocation(transitLoc, TENANT_A, co, transit, 'IN-TRANSIT', {
      isDefault: true,
      isSystem: true,
    });
    const coPosting = nextId();
    await q(
      `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
         idempotency_key, request_hash, occurred_at, document_date, effective_period_id, created_by, correlation_id)
       VALUES ($1::uuid, $2, $3, 'ADJUSTMENT', 'TEST', $1::uuid, $1::text, repeat('a', 64), now(), current_date,
               $4, $5, $1::uuid)`,
      [coPosting, TENANT_A, co, PERIOD[co], ACTOR],
    );
    await rejectsSp(
      () =>
        mov(co, 'ADJUSTMENT_IN', '1', { posting: coPosting, wh: transit, loc: transitLoc, sku }),
      '23514',
      'ADJUSTMENT_IN ke IN_TRANSIT',
      'inventory_in_transit_movement',
    );
  });
});

test('AT-PRJ-01: kunci proyeksi tidak dapat diubah; check saldo detail dan nilai; tanpa DELETE', async () => {
  await inTx(async () => {
    await seedPosting(CO_A1, { qty: '5' });
    await insertReservation(CO_A1, { qty: '3' });
    await q(
      `UPDATE inventory_balances SET quantity_reserved = 3 WHERE warehouse_id = $1 AND sku_id = $2`,
      [WH[CO_A1], SKU[CO_A1]],
    );
    await q(
      `INSERT INTO inventory_cost_balances (id, tenant_id, company_id, warehouse_id, sku_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [nextId(), TENANT_A, CO_A1, WH[CO_A1], SKU[CO_A1]],
    );
    await asApp({ tenant: TENANT_A, company: CO_A1 });
    // Celah review #96: memindah baris saldo ber-reserved ke pool lain.
    await rejectsSp(
      () =>
        q(`UPDATE inventory_balances SET warehouse_id = $1 WHERE warehouse_id = $2`, [
          WH_A1_SECOND,
          WH[CO_A1],
        ]),
      '23514',
      'pindah pool saldo',
      'inventory_projection_key_immutable',
    );
    await rejectsSp(
      () =>
        q(`UPDATE inventory_balance_details SET location_id = $1 WHERE location_id = $2`, [
          LOC_A1_SECOND,
          LOC[CO_A1],
        ]),
      '23514',
      'pindah lokasi detail',
      'inventory_projection_key_immutable',
    );
    await rejectsSp(
      () =>
        q(`UPDATE inventory_cost_balances SET sku_id = $1 WHERE sku_id = $2`, [
          SKU_A1_LOCKED,
          SKU[CO_A1],
        ]),
      '23514',
      'pindah SKU cost balance',
      'inventory_projection_key_immutable',
    );
    await rejectsSp(
      () =>
        q(`UPDATE inventory_balance_details SET quantity_on_hand = -1 WHERE location_id = $1`, [
          LOC[CO_A1],
        ]),
      '23514',
      'detail negatif',
      'inventory_balance_details_on_hand_ck',
    );
    await rejectsSp(
      () =>
        q(`UPDATE inventory_cost_balances SET inventory_value = -1 WHERE sku_id = $1`, [
          SKU[CO_A1],
        ]),
      '23514',
      'nilai negatif',
      'inventory_cost_balances_value_ck',
    );
    await rejectsSp(
      () => q(`DELETE FROM inventory_reservations`),
      '42501',
      'app_rw DELETE reservasi',
    );
    await rejectsSp(
      () => q(`DELETE FROM warehouses WHERE id = $1`, [WH_A1_SECOND]),
      '42501',
      'app_rw DELETE gudang',
    );
  });
});

test('AT-POST-08: commit posting tanpa gl link ditolak', async () => {
  await q('BEGIN');
  await seedPosting(CO_A1, { glLink: false });
  await rejects(q('COMMIT'), '23514', 'posting tanpa gl link', 'inventory_posting_gl_required');
  const { rows } = await q(
    `SELECT count(*)::int AS n FROM inventory_movements WHERE created_by = $1`,
    [ACTOR],
  );
  assert.equal(rows[0].n, 0, 'tidak ada movement yang tertinggal');
});

test('AT-POST-09: satu posting asal hanya punya satu reversal (0010)', async () => {
  await inTx(async () => {
    const { postingId } = await seedPosting(CO_A1);
    const reversal = (rid) =>
      q(
        `INSERT INTO inventory_postings (id, tenant_id, company_id, posting_type, source_type, source_id,
           idempotency_key, request_hash, occurred_at, document_date, effective_period_id, created_by,
           correlation_id, reversal_of_posting_id)
         VALUES ($1::uuid, $2, $3, 'REVERSAL', 'TEST', $1::uuid, $1::text, repeat('b', 64), now(),
                 current_date, $4, $5, $1::uuid, $6)`,
        [rid, TENANT_A, CO_A1, PERIOD[CO_A1], ACTOR, postingId],
      );
    await reversal(nextId());
    await rejectsSp(
      () => reversal(nextId()),
      '23505',
      'reversal kedua atas posting yang sama',
      'inventory_postings_reversal_uq',
    );
    const { rows } = await q(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'inventory_postings_reversal_uq'`,
    );
    assert.match(rows[0].indexdef, /WHERE \(reversal_of_posting_id IS NOT NULL\)/);
  });
});

test('AT-INV-RLS: tenant/company lain tidak terlihat dan tidak dapat ditulis', async () => {
  const tables = [
    'warehouses',
    'warehouse_locations',
    'inventory_postings',
    'inventory_movements',
    'inventory_balances',
    'inventory_balance_details',
    'inventory_cost_ledger',
    'inventory_cost_balances',
    'inventory_posting_gl_links',
    'inventory_reservations',
  ];
  // Contoh baris milik company target, disiapkan sebagai superuser, lalu dicoba
  // disisipkan ulang (id baru) dari konteks lain sebagai app_rw.
  async function rowsFor(co) {
    const { postingId, movementId } = await seedPosting(co);
    await insertReservation(co);
    await q(
      `INSERT INTO inventory_cost_ledger (tenant_id, company_id, warehouse_id, sku_id, inventory_posting_id,
         inventory_movement_id, quantity_delta, value_delta, balance_quantity_after, balance_value_after,
         average_cost_after, transaction_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 10, 100, 10, 100, 10, 'ADJUSTMENT', $7)`,
      [tenantOf(co), co, WH[co], SKU[co], postingId, movementId, ACTOR],
    );
    await q(
      `INSERT INTO inventory_cost_balances (id, tenant_id, company_id, warehouse_id, sku_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [nextId(), tenantOf(co), co, WH[co], SKU[co]],
    );
    const out = {};
    for (const t of tables) {
      const { rows } = await q(
        `SELECT to_jsonb(x) AS j FROM ${t} x WHERE company_id = $1 LIMIT 1`,
        [co],
      );
      out[t] = rows[0].j;
    }
    return out;
  }
  const GENERATED = ['quantity_available', 'quantity_remaining'];
  async function tryInsert(t, row) {
    const r = { ...row };
    for (const g of GENERATED) delete r[g];
    if (t === 'inventory_cost_ledger') delete r.id;
    else r.id = nextId();
    if ('idempotency_key' in r) r.idempotency_key = nextId();
    if ('code' in r) r.code = `RLS-${nextId().slice(-4)}`;
    if ('posting_purpose' in r) r.posting_purpose = 'P-13';
    if ('is_default' in r) r.is_default = false;
    const cols = Object.keys(r);
    await q(
      `INSERT INTO ${t} (${cols.join(', ')})
       SELECT ${cols.join(', ')} FROM jsonb_populate_record(NULL::${t}, $1)`,
      [JSON.stringify(r)],
    );
  }

  for (const [ctx, target, label] of [
    [{ tenant: TENANT_A, company: CO_A1 }, CO_A2, 'company lain, tenant sama'],
    [{ tenant: TENANT_A }, CO_B1, 'tenant lain dari konteks tenant'],
  ]) {
    await inTx(async () => {
      const targetRows = await rowsFor(target);
      await seedPosting(CO_A1);
      await asApp(ctx);
      for (const t of tables) {
        const { rows } = await q(`SELECT count(*)::int AS n FROM ${t} WHERE company_id = $1`, [
          target,
        ]);
        assert.equal(rows[0].n, 0, `${label}: ${t} terlihat`);
      }
      for (const t of tables) {
        await q('SAVEPOINT w');
        let rejected = null;
        try {
          await tryInsert(t, targetRows[t]);
        } catch (err) {
          rejected = err;
        } finally {
          await q('ROLLBACK TO SAVEPOINT w');
        }
        assert.ok(rejected, `${label}: INSERT ${t} DITERIMA`);
        // RLS (42501), atau trigger BEFORE INSERT yang tidak dapat melihat baris induk
        // di bawah RLS (23514) — keduanya menolak tanpa membocorkan data.
        assert.ok(
          ['42501', '23514'].includes(rejected.code),
          `${label}: ${t} ditolak dengan ${rejected.code} (${rejected.message})`,
        );
      }
    });
  }
  await inTx(async () => {
    await asApp({ tenant: TENANT_A, company: CO_A1 });
    const { rows } = await q(`SELECT count(*)::int AS n FROM warehouses`);
    assert.ok(rows[0].n > 0, 'company A1 melihat gudangnya sendiri');
  });
  await inTx(async () => {
    await asApp({});
    const { rows } = await q(`SELECT count(*)::int AS n FROM warehouses`);
    assert.equal(rows[0].n, 0, 'tanpa konteks: nol baris');
  });
});
