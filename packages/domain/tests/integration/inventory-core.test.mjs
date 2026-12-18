/**
 * R1a S3a — mesin posting, reservasi, ketersediaan, provisioning gudang terhadap
 * PostgreSQL nyata (kontrak docs/contracts/r1a/04-erd-inventory.md §5,
 * 05-kontrak-trpc-inventory.md §2.2 dan §6).
 *
 * Kerja berjalan lewat koneksi `app_rw` (RLS berlaku) di `runInventoryUnit`.
 * Fixture tenant/company/SKU ditulis koneksi admin.
 *
 *   AT-POST-01  Port produksi: posting ditolak ACCOUNT_MAPPING_MISSING, nol baris.
 *   AT-INV-07   Receipt 3 unit Rp1.000, issue 1 × 3: qty 0, nilai tepat 0; R-08 tiap langkah.
 *   AT-INV-02*  Quantity dibaca dari inventory_balances di bawah lock (bagian R-06 → S10).
 *   AT-INV-24*  Gagal di port jurnal/periode: rollback penuh; ulang key sama berhasil.
 *   AT-POST-02  Replay (juga saat port periode kini menolak), konflik payload, 20 paralel.
 *   AT-POST-03  Keluar > available ditolak; issue paralel tidak pernah negatif.
 *   AT-POST-04  Dua posting mengunci (W1,S1),(W2,S1) urutan berlawanan tanpa error ke klien.
 *   AT-POST-05  Reversal keluar mengembalikan qty+nilai; reversal masuk setelah ada keluar ditolak.
 *   AT-POST-06  Nonaktifkan gudang paralel dengan posting: menunggu, lalu ditolak (tidak pernah INACTIVE bersaldo).
 *   AT-POST-07  Tidak ada impor @solva/domain/testing di src (lihat juga ESLint).
 *   AT-RSV-04   reserve paralel > available: sebagian berhasil; reserved = SUM sisa ACTIVE.
 *   AT-RSV-05   release ganda CONFLICT; reserve + release bersamaan tanpa deadlock.
 *   AT-RSV-06   getAvailability abaikan IN_TRANSIT, non-sellable, INACTIVE.
 *   AT-WH-10    provisionTenant membuat IN_TRANSIT + MAIN; rerun tanpa duplikasi; verify.
 *
 * Uji yang meng-commit posting hanya untuk DB sekali pakai (kontrak 04 §8).
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva_it \
 *   APP_DATABASE_URL=postgres://app_rw:app_rw@127.0.0.1:5432/solva_it \
 *     pnpm --filter @solva/domain test:inventory
 */
/* global process, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import {
  ensureCompanyWarehouses,
  getAvailability,
  postInventory,
  seedRegistry,
  provisionTenant,
  releaseReservations,
  reserve,
  runInventoryUnit,
  verifyProvisionedTenant,
} from '../../dist/index.js';
import { createInventoryPoster } from '../../dist/testing.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
const PERIOD = '01900000-0000-7000-8000-0000000000aa';

let admin;
let pool;

const okPorts = {
  resolvePostingPeriod: async () => PERIOD,
  writeInventoryJournal: async () => [
    { postingPurpose: 'TEST', journalEntryId: null, skipReason: 'NO_GL_IMPACT' },
  ],
};
const post = createInventoryPoster(okPorts);

function ctxOf(co, userId = co.userId) {
  return {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId,
    tenantId: co.tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(),
    platformRoles: new Set(),
    mfaSatisfied: true,
  };
}
const scopeOf = (co, ctx) => ({
  tenantId: co.tenantId,
  companyId: co.companyId,
  userId: co.userId,
  correlationId: ctx.correlationId,
});

/** Jalankan satu unit kerja inventory sebagai app_rw. */
async function unit(co, fn) {
  const ctx = ctxOf(co);
  return runInventoryUnit(pool, ctx, (tx) => fn(tx, scopeOf(co, ctx)));
}
const runPost = (co, req, poster = post) => unit(co, (tx, scope) => poster(tx, scope, req));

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

const PLAN_ID = randomUUID();
let tenantId;

async function companyFixture(opts = {}) {
  const companyId = randomUUID();
  const userId = randomUUID();
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT INV ${companyId.slice(0, 8)}`, userId],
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
       VALUES ($1, $2, $3, 'Kopi', 'kopi', 'ACTIVE', $4)`,
      [prod, tenantId, companyId, userId],
    );
    const skus = [];
    for (let i = 0; i < (opts.skus ?? 2); i += 1) {
      const sku = randomUUID();
      await client.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'ACTIVE', $7)`,
        [sku, tenantId, companyId, prod, `K-${i}`, uom, userId],
      );
      skus.push(sku);
    }
    // Gudang kedua (W2) untuk uji multi-pool.
    const w2 = randomUUID();
    await client.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'W2', 'W2', $4)`,
      [w2, tenantId, companyId, userId],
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
      w1: wh.defaultWarehouseId,
      w2,
      transit: wh.inTransitId,
      skus,
      uom,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const req = (lines, extra = {}) => ({
  postingType: 'ADJUSTMENT',
  sourceType: 'TEST',
  sourceId: randomUUID(),
  idempotencyKey: randomUUID(),
  documentDate: today(),
  occurredAt: new Date().toISOString(),
  lines,
  ...extra,
});
const receipt = (co, qty, value, wh = co.w1, sku = co.skus[0]) =>
  runPost(
    co,
    req(
      [{ warehouseId: wh, skuId: sku, movementType: 'RECEIPT_IN', quantity: qty, inValue: value }],
      {
        postingType: 'RECEIPT',
      },
    ),
  );
const issue = (co, qty, wh = co.w1, sku = co.skus[0], extra = {}) =>
  runPost(
    co,
    req([{ warehouseId: wh, skuId: sku, movementType: 'ISSUE_OUT', quantity: qty, ...extra }], {
      postingType: 'ISSUE',
    }),
  );

async function poolState(co, wh = co.w1, sku = co.skus[0]) {
  const { rows } = await admin.query(
    `SELECT b.quantity_on_hand::text AS qty, b.quantity_reserved::text AS reserved,
            c.inventory_value::text AS value, c.average_cost::text AS avg,
            (SELECT COALESCE(SUM(m.quantity_delta), 0)::text FROM inventory_movements m
              WHERE m.warehouse_id = b.warehouse_id AND m.sku_id = b.sku_id) AS ledger_qty,
            (SELECT COALESCE(SUM(l.value_delta), 0)::text FROM inventory_cost_ledger l
              WHERE l.warehouse_id = b.warehouse_id AND l.sku_id = b.sku_id) AS ledger_value,
            (SELECT COALESCE(SUM(r.quantity_remaining), 0)::text FROM inventory_reservations r
              WHERE r.warehouse_id = b.warehouse_id AND r.sku_id = b.sku_id AND r.status = 'ACTIVE') AS active_res
       FROM inventory_balances b
       JOIN inventory_cost_balances c ON c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id
      WHERE b.warehouse_id = $1 AND b.sku_id = $2`,
    [wh, sku],
  );
  return rows[0];
}

/** R-08: proyeksi = SUM ledger untuk qty dan nilai. */
async function assertR08(co, wh, sku) {
  const s = await poolState(co, wh, sku);
  assert.equal(Number(s.qty), Number(s.ledger_qty), `R-08 qty ${JSON.stringify(s)}`);
  assert.equal(Number(s.value), Number(s.ledger_value), `R-08 nilai ${JSON.stringify(s)}`);
  return s;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 6 });
  pool = new Pool({ connectionString: APP_URL, max: 30 });
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'S3a') ON CONFLICT DO NOTHING`,
    [PLAN_ID, `S3A-${PLAN_ID.slice(0, 6)}`],
  );
  tenantId = randomUUID();
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `inv-${tenantId.slice(0, 8)}`, PLAN_ID],
  );
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S3a mesin posting', () => {
  it('AT-POST-01: port produksi menolak ACCOUNT_MAPPING_MISSING tanpa baris tertinggal', async () => {
    const co = await companyFixture();
    await rejectsCode(
      runPost(
        co,
        req(
          [
            {
              warehouseId: co.w1,
              skuId: co.skus[0],
              movementType: 'RECEIPT_IN',
              quantity: '1',
              inValue: '10',
            },
          ],
          {
            postingType: 'RECEIPT',
          },
        ),
        postInventory,
      ),
      'ACCOUNT_MAPPING_MISSING',
      'posting produksi',
    );
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM inventory_postings WHERE company_id = $1`,
      [co.companyId],
    );
    assert.equal(rows[0].n, 0);
  });

  it('AT-INV-07: 3 unit Rp1.000, keluar 1 × 3 → qty 0 dan nilai tepat 0', async () => {
    const co = await companyFixture();
    await receipt(co, '3', '1000');
    let s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.avg, '333.33333333');
    const values = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await issue(co, '1');
      values.push(r.lines[0].valueDelta);
      s = await assertR08(co, co.w1, co.skus[0]);
    }
    // Average dihitung ulang tiap langkah (3.1.14.3): 333.33333333 → 333.33335000 → 333.33330000.
    assert.deepEqual(values, ['-333.3333', '-333.3334', '-333.3333']);
    assert.equal(s.qty, '0.000000');
    assert.equal(s.value, '0.0000');
  });

  it('AT-INV-02 (parsial): validasi stok memakai inventory_balances, bukan cost ledger', async () => {
    const co = await companyFixture();
    await receipt(co, '3', '300');
    // Proyeksi dibuat menyimpang dari ledger (simulasi drift); mesin wajib percaya proyeksi terkunci.
    await admin.query(
      `UPDATE inventory_balances SET quantity_on_hand = 1 WHERE warehouse_id = $1 AND sku_id = $2`,
      [co.w1, co.skus[0]],
    );
    await rejectsCode(issue(co, '2'), 'INSUFFICIENT_STOCK', 'drift');
  });

  it('AT-INV-24 (S3a): gagal di port jurnal/periode → rollback penuh; ulang key sama berhasil', async () => {
    const co = await companyFixture();
    const r = req(
      [
        {
          warehouseId: co.w1,
          skuId: co.skus[0],
          movementType: 'RECEIPT_IN',
          quantity: '2',
          inValue: '20',
        },
      ],
      {
        postingType: 'RECEIPT',
      },
    );
    const boomJournal = createInventoryPoster({
      ...okPorts,
      writeInventoryJournal: async () => {
        throw Object.assign(new Error('boom'), { code: 'XX000' });
      },
    });
    const boomPeriod = createInventoryPoster({
      ...okPorts,
      resolvePostingPeriod: async () => {
        throw Object.assign(new Error('boom'), { code: 'XX000' });
      },
    });
    await assert.rejects(runPost(co, r, boomJournal));
    await assert.rejects(runPost(co, r, boomPeriod));
    for (const t of [
      'inventory_postings',
      'inventory_movements',
      'inventory_cost_ledger',
      'inventory_posting_gl_links',
    ]) {
      const { rows } = await admin.query(
        `SELECT count(*)::int AS n FROM ${t} WHERE company_id = $1`,
        [co.companyId],
      );
      assert.equal(rows[0].n, 0, `${t} tertinggal`);
    }
    const { rows: ev } = await admin.query(
      `SELECT count(*)::int AS n FROM outbox_events WHERE company_id = $1`,
      [co.companyId],
    );
    assert.equal(ev[0].n, 0, 'outbox tertinggal');
    const ok = await runPost(co, r);
    assert.equal(ok.replayed, false);
    await assertR08(co, co.w1, co.skus[0]);
  });

  it('AT-POST-02: replay, replay saat port periode menolak, konflik payload, 20 paralel', async () => {
    const co = await companyFixture();
    const r = req(
      [
        {
          warehouseId: co.w1,
          skuId: co.skus[0],
          movementType: 'RECEIPT_IN',
          quantity: '5',
          inValue: '50',
        },
      ],
      {
        postingType: 'RECEIPT',
      },
    );
    const first = await runPost(co, r);
    const again = await runPost(co, r);
    assert.equal(again.replayed, true);
    assert.equal(again.postingId, first.postingId);
    assert.deepEqual(again.lines, first.lines);
    // Periode kini ditutup (port menolak): replay tetap mengembalikan hasil asal.
    const closed = createInventoryPoster({
      ...okPorts,
      resolvePostingPeriod: async () => {
        throw new Error('periode tertutup');
      },
    });
    const replayClosed = await runPost(co, r, closed);
    assert.equal(replayClosed.postingId, first.postingId);
    await rejectsCode(
      runPost(co, { ...r, lines: [{ ...r.lines[0], quantity: '6' }] }),
      'IDEMPOTENCY_CONFLICT',
      'payload beda',
    );

    const p = req(
      [
        {
          warehouseId: co.w1,
          skuId: co.skus[1],
          movementType: 'RECEIPT_IN',
          quantity: '1',
          inValue: '1',
        },
      ],
      {
        postingType: 'RECEIPT',
      },
    );
    const results = await Promise.all(Array.from({ length: 20 }, () => runPost(co, p)));
    assert.equal(new Set(results.map((x) => x.postingId)).size, 1);
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM inventory_postings WHERE company_id = $1 AND idempotency_key = $2`,
      [co.companyId, p.idempotencyKey],
    );
    assert.equal(rows[0].n, 1);
    const s = await assertR08(co, co.w1, co.skus[1]);
    assert.equal(s.qty, '1.000000');
  });

  it('AT-POST-03: keluar > available ditolak; 10 issue paralel atas stok 5', async () => {
    const co = await companyFixture();
    await receipt(co, '5', '500');
    await rejectsCode(issue(co, '6'), 'INSUFFICIENT_STOCK', 'melebihi');
    const settled = await Promise.allSettled(Array.from({ length: 10 }, () => issue(co, '1')));
    const ok = settled.filter((x) => x.status === 'fulfilled').length;
    const failed = settled.filter((x) => x.status === 'rejected');
    assert.equal(ok, 5);
    for (const f of failed) assert.equal(f.reason.code, 'INSUFFICIENT_STOCK');
    const s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.qty, '0.000000');
    assert.equal(s.value, '0.0000');
  });

  it('AT-POST-04: dua pool urutan berlawanan, paralel, tanpa error ke klien', async () => {
    const co = await companyFixture();
    await receipt(co, '100', '1000', co.w1);
    await receipt(co, '100', '1000', co.w2);
    const lineA = {
      warehouseId: co.w1,
      skuId: co.skus[0],
      movementType: 'ADJUSTMENT_OUT',
      quantity: '1',
    };
    const lineB = {
      warehouseId: co.w2,
      skuId: co.skus[0],
      movementType: 'ADJUSTMENT_OUT',
      quantity: '1',
    };
    const jobs = Array.from({ length: 20 }, (_, i) =>
      runPost(co, req(i % 2 === 0 ? [lineA, lineB] : [lineB, lineA])),
    );
    const results = await Promise.all(jobs);
    assert.equal(results.length, 20);
    assert.equal((await assertR08(co, co.w1, co.skus[0])).qty, '80.000000');
    assert.equal((await assertR08(co, co.w2, co.skus[0])).qty, '80.000000');
  });

  it('AT-POST-05: reversal keluar memulihkan qty+nilai; reversal masuk setelah ada keluar ditolak', async () => {
    const co = await companyFixture();
    const inbound = await receipt(co, '4', '400');
    const before = await poolState(co);
    const out = await issue(co, '1');
    const rev = await runPost(
      co,
      req([], { postingType: 'REVERSAL', reversalOfPostingId: out.postingId }),
    );
    assert.equal(rev.lines[0].quantityDelta, '1.000000');
    assert.equal(rev.lines[0].valueDelta, '100.0000');
    const after = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(after.qty, before.qty);
    assert.equal(after.value, before.value);
    await rejectsCode(
      runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: out.postingId })),
      'REVERSAL_NOT_ALLOWED',
      'dibalik dua kali',
    );
    await rejectsCode(
      runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: inbound.postingId })),
      'REVERSAL_NOT_ALLOWED',
      'reversal masuk setelah keluar',
    );
  });

  it('AT-POST-06: nonaktifkan gudang paralel dengan posting tidak pernah menghasilkan gudang INACTIVE bersaldo', async () => {
    const co = await companyFixture();
    // Posting masuk ke W2 ditahan sebelum commit; nonaktifkan W2 di sesi lain.
    const ctx = ctxOf(co);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const startedP = new Promise((resolve) => {
      started = resolve;
    });
    const posting = runInventoryUnit(pool, ctx, async (tx) => {
      const r = await post(
        tx,
        scopeOf(co, ctx),
        req(
          [
            {
              warehouseId: co.w2,
              skuId: co.skus[0],
              movementType: 'RECEIPT_IN',
              quantity: '1',
              inValue: '1',
            },
          ],
          {
            postingType: 'RECEIPT',
          },
        ),
      );
      started();
      await gate;
      return r;
    });
    await startedP;
    const deactivate = admin.query(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [
      co.w2,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await posting;
    await assert.rejects(deactivate, (err) => err.constraint === 'warehouse_inactive_with_stock');
    const { rows } = await admin.query(`SELECT status FROM warehouses WHERE id = $1`, [co.w2]);
    assert.equal(rows[0].status, 'ACTIVE');
  });

  it('AT-POST-07: tidak ada impor @solva/domain/testing atau createInventoryPoster di src', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const offenders = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mts)$/.test(name)) {
          const text = readFileSync(p, 'utf8');
          const rel = p.slice(root.length + 1);
          if (
            rel === 'packages/domain/src/testing.ts' ||
            rel === 'packages/domain/src/inventory/posting.ts'
          )
            continue;
          if (text.includes('@solva/domain/testing') || /\bcreateInventoryPoster\b/.test(text))
            offenders.push(rel);
        }
      }
    };
    for (const base of ['apps', 'packages']) {
      for (const pkg of readdirSync(join(root, base))) {
        const src = join(root, base, pkg, 'src');
        try {
          if (statSync(src).isDirectory()) walk(src);
        } catch {
          // paket tanpa src
        }
      }
    }
    assert.deepEqual(offenders, []);
  });
});

describe('S3a reservasi dan ketersediaan', () => {
  it('AT-RSV-04: reserve paralel melebihi available', async () => {
    const co = await companyFixture();
    await receipt(co, '5', '50');
    const settled = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        unit(co, (tx, scope) =>
          reserve(tx, scope, {
            sourceType: 'ORDER_LINE',
            lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '1' }],
          }),
        ),
      ),
    );
    assert.equal(settled.filter((x) => x.status === 'fulfilled').length, 5);
    for (const f of settled.filter((x) => x.status === 'rejected'))
      assert.equal(f.reason.code, 'INSUFFICIENT_STOCK');
    const s = await poolState(co);
    assert.equal(s.reserved, '5.000000');
    assert.equal(Number(s.reserved), Number(s.active_res));
    // Reservasi atomik: satu baris gagal → seluruh panggilan gagal.
    await rejectsCode(
      unit(co, (tx, scope) =>
        reserve(tx, scope, {
          sourceType: 'ORDER_LINE',
          lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '1' }],
        }),
      ),
      'INSUFFICIENT_STOCK',
      'stok habis',
    );
    // Issue biasa tidak boleh memakan stok yang direservasi.
    await rejectsCode(issue(co, '1'), 'INSUFFICIENT_STOCK', 'issue atas stok tercadang');
  });

  it('AT-RSV-05: release ganda CONFLICT; reserve + release bersamaan tanpa deadlock; konsumsi lewat issue', async () => {
    const co = await companyFixture();
    await receipt(co, '10', '100');
    const refs = await unit(co, (tx, scope) =>
      reserve(tx, scope, {
        sourceType: 'ORDER_LINE',
        lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '3' }],
      }),
    );
    await unit(co, (tx, scope) =>
      releaseReservations(tx, scope, {
        reservationIds: [refs[0].reservationId],
        reason: 'CANCELLED',
      }),
    );
    await rejectsCode(
      unit(co, (tx, scope) =>
        releaseReservations(tx, scope, {
          reservationIds: [refs[0].reservationId],
          reason: 'CANCELLED',
        }),
      ),
      'CONFLICT',
      'release ganda',
    );
    assert.equal((await poolState(co)).reserved, '0.000000');

    const toRelease = await Promise.all(
      Array.from({ length: 5 }, () =>
        unit(co, (tx, scope) =>
          reserve(tx, scope, {
            sourceType: 'ORDER_LINE',
            lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '1' }],
          }),
        ),
      ),
    );
    await Promise.all([
      ...toRelease.map((r) =>
        unit(co, (tx, scope) =>
          releaseReservations(tx, scope, {
            reservationIds: [r[0].reservationId],
            reason: 'EXPIRED',
          }),
        ),
      ),
      ...Array.from({ length: 5 }, () =>
        unit(co, (tx, scope) =>
          reserve(tx, scope, {
            sourceType: 'ORDER_LINE',
            lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '1' }],
          }),
        ),
      ),
    ]);
    let s = await poolState(co);
    assert.equal(s.reserved, '5.000000');
    assert.equal(Number(s.reserved), Number(s.active_res));

    // Issue yang mengonsumsi reservasinya sendiri (S7) diterima walau available = 5.
    const [own] = await unit(co, (tx, scope) =>
      reserve(tx, scope, {
        sourceType: 'ORDER_LINE',
        lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '5' }],
      }),
    );
    await issue(co, '5', co.w1, co.skus[0], { consumeReservationId: own.reservationId });
    s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.qty, '5.000000');
    assert.equal(s.reserved, '5.000000');
    assert.equal(Number(s.reserved), Number(s.active_res));
  });

  it('AT-RSV-06: getAvailability hanya gudang PHYSICAL, sellable, ACTIVE', async () => {
    const co = await companyFixture();
    await receipt(co, '2', '20', co.w1);
    await receipt(co, '3', '30', co.w2);
    const sellable = await unit(co, (tx) => getAvailability(tx, { skuIds: [co.skus[0]] }));
    assert.deepEqual(new Set(sellable.map((r) => r.warehouseId)), new Set([co.w1, co.w2]));
    await admin.query(`UPDATE warehouses SET is_sellable = false WHERE id = $1`, [co.w2]);
    const after = await unit(co, (tx) => getAvailability(tx, { skuIds: [co.skus[0]] }));
    assert.deepEqual(
      after.map((r) => r.warehouseId),
      [co.w1],
    );
    assert.ok(!after.some((r) => r.warehouseId === co.transit));
    await rejectsCode(
      unit(co, (tx, scope) =>
        reserve(tx, scope, {
          sourceType: 'ORDER_LINE',
          lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w2, qty: '1' }],
        }),
      ),
      'VALIDATION_FAILED',
      'reservasi gudang non-sellable',
    );
  });
});

describe('S3a provisioning gudang', () => {
  it('AT-WH-10: provisionTenant membuat IN_TRANSIT + MAIN; rerun tanpa duplikasi; verify', async () => {
    const userId = randomUUID();
    await admin.query(
      `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Owner', 'ACTIVE')`,
      [userId, `owner-${userId}@example.test`],
    );
    const slug = `wh-${randomUUID().slice(0, 8)}`;
    const { rows: plan } = await admin.query(`SELECT code FROM plans WHERE id = $1`, [PLAN_ID]);
    const input = {
      idempotencyKey: randomUUID(),
      slug,
      tenantName: 'WH Test',
      planCode: plan[0].code,
      company: { legalName: 'PT WH', displayName: 'WH' },
      owner: { userId },
      storefront: { name: 'Toko WH', subdomain: slug },
      correlationId: 'c',
    };
    const first = await provisionTenant(admin, input);
    await provisionTenant(admin, { ...input, idempotencyKey: randomUUID() });
    const { rows } = await admin.query(
      `SELECT warehouse_type, is_default, code FROM warehouses WHERE company_id = $1 ORDER BY warehouse_type`,
      [first.companyId],
    );
    assert.deepEqual(rows, [
      { warehouse_type: 'IN_TRANSIT', is_default: false, code: 'IN-TRANSIT' },
      { warehouse_type: 'PHYSICAL', is_default: true, code: 'MAIN' },
    ]);
    assert.deepEqual(await verifyProvisionedTenant(admin, first.tenantId), []);
    // Hapus gudang fisik untuk membuktikan verify menangkap yang hilang.
    await admin.query(`DELETE FROM warehouse_locations WHERE company_id = $1 AND NOT is_system`, [
      first.companyId,
    ]);
    await admin.query(
      `DELETE FROM warehouses WHERE company_id = $1 AND warehouse_type = 'PHYSICAL'`,
      [first.companyId],
    );
    assert.deepEqual(await verifyProvisionedTenant(admin, first.tenantId), ['warehouse_default']);
  });
});
