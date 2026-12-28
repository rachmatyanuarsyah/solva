/**
 * R1a S3a — mesin posting, reservasi, ketersediaan, provisioning gudang terhadap
 * PostgreSQL nyata (kontrak docs/contracts/r1a/04-erd-inventory.md §5,
 * 05-kontrak-trpc-inventory.md §2.2 dan §6).
 *
 * Kerja berjalan lewat koneksi `app_rw` (RLS berlaku) di `runInventoryUnit`.
 * Fixture tenant/company/SKU ditulis koneksi admin.
 *
 *   AT-POST-01  Port produksi menolak company tanpa pengesahan kebijakan, nol
 *               baris. Jenis posting lain diuji di inventory-gl.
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
 *   AT-POST-05b Reversal paralel atas posting yang sama: tepat satu berhasil.
 *   AT-POST-05c Reversal masuk berhasil / melebihi available / posting campuran (DEF-R1A-22).
 *   AT-WAC-01   ADJUSTMENT_IN dengan/tanpa unitCost, baris ganda, average per langkah.
 *   AT-DET-01   Proyeksi detail per lokasi.
 *   AT-RSV-07   Konsumsi reservasi sebagian.
 *   AT-RSV-08   Variasi huruf UUID tidak menggandakan konsumsi reservasi.
 *   AT-WAC-02   Nilai keluar dibatasi sisa nilai pool pada kuantitas ekstrem (#98 opsi A,
 *               3.1.14.3 butir 3): tidak ditolak, nilai tidak negatif, R-08 lulus.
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

const CORRELATION_ID = randomUUID();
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

let admin;
let pool;

const okPorts = {
  resolvePostingPeriod: testPeriod,
  writeInventoryJournal: async () => [
    { postingPurpose: 'P-12', journalEntryId: null, skipReason: 'NO_GL_IMPACT' },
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

async function rejectsCode(promise, code, message, reason) {
  await assert.rejects(promise, (err) => {
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    if (reason !== undefined) assert.equal(err.details?.reason, reason, message);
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
    await client.query(`SELECT accounting_provision_company($1, $2, $3)`, [
      tenantId,
      companyId,
      userId,
    ]);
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
  // Bandingkan sebagai NUMERIC di database, bukan Number() (presisi besar).
  const { rows } = await admin.query(
    `SELECT $1::numeric = $2::numeric AS qty_ok, $3::numeric = $4::numeric AS value_ok`,
    [s.qty, s.ledger_qty, s.value, s.ledger_value],
  );
  assert.equal(rows[0].qty_ok, true, `R-08 qty ${JSON.stringify(s)}`);
  assert.equal(rows[0].value_ok, true, `R-08 nilai ${JSON.stringify(s)}`);
  return s;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 6 });
  // Gerbang tenant kedua (DEF-R1A-30): DB uji berisi banyak tenant sintetis, jadi versi
  // kebijakan 1 ditandai sudah direview akuntan (data uji, bukan review sungguhan).
  await admin.query(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
  pool = new Pool({ connectionString: APP_URL, max: 30 });
  const c = await admin.connect();
  try {
    await seedRegistry(c);
    // Titik gagal uji AT-INV-24: aktif hanya bila sesi men-set app.test_fail_point.
    await c.query(`CREATE OR REPLACE FUNCTION inv_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('app.test_fail_point', true) = TG_TABLE_NAME THEN
          RAISE EXCEPTION 'uji gagal di %', TG_TABLE_NAME;
        END IF;
        RETURN NEW;
      END; $$`);
    await c.query(`DROP TRIGGER IF EXISTS inv_test_fail ON inventory_movements`);
    await c.query(`CREATE TRIGGER inv_test_fail AFTER INSERT ON inventory_movements
                   FOR EACH ROW EXECUTE FUNCTION inv_test_fail()`);
    await c.query(`DROP TRIGGER IF EXISTS inv_test_fail ON inventory_balances`);
    await c.query(`CREATE TRIGGER inv_test_fail AFTER UPDATE ON inventory_balances
                   FOR EACH ROW EXECUTE FUNCTION inv_test_fail()`);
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
  await admin?.query(`DROP TRIGGER IF EXISTS inv_test_fail ON inventory_movements`).catch(() => {});
  await admin?.query(`DROP TRIGGER IF EXISTS inv_test_fail ON inventory_balances`).catch(() => {});
  await admin?.query(`DROP FUNCTION IF EXISTS inv_test_fail()`).catch(() => {});
  await admin?.end();
});

describe('S3a mesin posting', () => {
  it('AT-POST-01: port produksi menolak company tanpa pengesahan kebijakan, tanpa baris tertinggal', async () => {
    const co = await companyFixture();
    await rejectsCode(
      runPost(
        co,
        req(
          [
            {
              warehouseId: co.w1,
              skuId: co.skus[0],
              movementType: 'OPENING_IN',
              quantity: '1',
              inValue: '10',
            },
          ],
          {
            postingType: 'OPENING_BALANCE',
          },
        ),
        postInventory,
      ),
      'POLICY_APPROVAL_REQUIRED',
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

  it('AT-INV-24 (S3a): gagal setelah movement, setelah update saldo, di port jurnal/periode → rollback penuh; ulang key sama berhasil', async () => {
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
    const boom = () => {
      throw Object.assign(new Error('boom'), { code: 'XX000' });
    };
    const boomJournal = createInventoryPoster({
      ...okPorts,
      writeInventoryJournal: async () => boom(),
    });
    const boomPeriod = createInventoryPoster({
      ...okPorts,
      resolvePostingPeriod: async () => boom(),
    });
    await assert.rejects(runPost(co, r, boomJournal));
    await assert.rejects(runPost(co, r, boomPeriod));
    // Titik gagal di database (trigger uji `inv_test_fail`, aktif hanya bila app.test_fail_point di-set).
    for (const point of ['inventory_movements', 'inventory_balances']) {
      await assert.rejects(
        unit(co, async (tx, scope) => {
          await tx.query(`SELECT set_config('app.test_fail_point', $1, true)`, [point]);
          return post(tx, scope, r);
        }),
        (err) => /uji gagal di/.test(err.message),
      );
    }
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

  /** Tunggu sampai ada sesi yang menunggu lock (bukti race benar-benar terjadi). */
  async function waitForLockWait(pattern) {
    for (let i = 0; i < 100; i += 1) {
      const { rows } = await admin.query(
        `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`,
        [pattern],
      );
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`tidak ada sesi yang menunggu lock untuk ${pattern}`);
  }

  /** Posting yang ditahan sebelum commit; `release()` melanjutkannya. */
  function heldPosting(co, request) {
    const ctx = ctxOf(co);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const startedP = new Promise((resolve) => {
      started = resolve;
    });
    const done = runInventoryUnit(pool, ctx, async (tx) => {
      const r = await post(tx, scopeOf(co, ctx), request);
      started();
      await gate;
      return r;
    });
    return { done, startedP, release: () => release() };
  }

  it('AT-POST-06: posting vs nonaktifkan gudang / ubah track_inventory — race tertutup lock', async () => {
    const co = await companyFixture();
    // (a) Posting dulu, ditahan; nonaktifkan W2 di sesi lain → menunggu lock, lalu ditolak.
    const a = heldPosting(
      co,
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
    await a.startedP;
    const deactivate = admin.query(
      `UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1 /* post06a */`,
      [co.w2],
    );
    await waitForLockWait('%post06a%');
    a.release();
    await a.done;
    await assert.rejects(deactivate, (err) => err.constraint === 'warehouse_inactive_with_stock');
    assert.equal(
      (await admin.query(`SELECT status FROM warehouses WHERE id = $1`, [co.w2])).rows[0].status,
      'ACTIVE',
    );

    // (b) Nonaktifkan dulu (transaksi ditahan); posting menunggu lalu ditolak gudang tidak aktif.
    const w3 = randomUUID();
    await admin.query(
      `WITH w AS (INSERT INTO warehouses (id, tenant_id, company_id, code, name, created_by)
                  VALUES ($1, $2, $3, 'W3', 'W3', $4) RETURNING id)
       INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, is_default, created_by)
       SELECT $5, $2, $3, w.id, 'MAIN', 'Main', true, $4 FROM w`,
      [w3, co.tenantId, co.companyId, co.userId, randomUUID()],
    );
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [w3]);
      const posting = runPost(
        co,
        req(
          [
            {
              warehouseId: w3,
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
      await waitForLockWait('%FROM warehouses WHERE id = ANY%');
      await holder.query('COMMIT');
      await rejectsCode(posting, 'VALIDATION_FAILED', 'posting ke gudang yang baru dinonaktifkan');
    } finally {
      holder.release();
    }

    // (c) Posting dulu (ditahan); ubah track_inventory SKU → menunggu, lalu ditolak trigger.
    const c = heldPosting(
      co,
      req(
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
      ),
    );
    await c.startedP;
    const untrack = admin.query(
      `UPDATE skus SET track_inventory = false WHERE id = $1 /* post06c */`,
      [co.skus[1]],
    );
    await waitForLockWait('%post06c%');
    c.release();
    await c.done;
    await assert.rejects(untrack, (err) => err.constraint === 'sku_inventory_fields_locked');
  });

  it('AT-POST-05b: reversal paralel atas posting yang sama — hanya satu berhasil (B1 review #97)', async () => {
    const co = await companyFixture();
    await receipt(co, '4', '400');
    const out = await issue(co, '1');
    const settled = await Promise.allSettled(
      // Variasi huruf UUID: kunci lock wajib sama (B1-bis review #97).
      Array.from({ length: 6 }, (_, i) => {
        const id = out.postingId;
        const variant =
          i % 3 === 0
            ? id
            : i % 3 === 1
              ? id.toUpperCase()
              : id.replace(/[a-f]/g, (c, k) => (k % 2 ? c.toUpperCase() : c));
        return runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: variant }));
      }),
    );
    assert.equal(settled.filter((x) => x.status === 'fulfilled').length, 1);
    for (const f of settled.filter((x) => x.status === 'rejected'))
      assert.equal(f.reason.code, 'REVERSAL_NOT_ALLOWED');
    const s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.qty, '4.000000');
    assert.equal(s.value, '400.0000');
  });

  it('AT-POST-05c: reversal masuk berhasil; melebihi available → REVERSAL_NOT_ALLOWED; posting campuran dibalik utuh', async () => {
    const co = await companyFixture();
    const r1 = await receipt(co, '2', '200');
    const rev = await runPost(
      co,
      req([], { postingType: 'REVERSAL', reversalOfPostingId: r1.postingId }),
    );
    assert.equal(rev.lines[0].quantityDelta, '-2.000000');
    assert.equal(rev.lines[0].valueDelta, '-200.0000');
    let s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.qty, '0.000000');
    assert.equal(s.value, '0.0000');

    const r2 = await receipt(co, '3', '300');
    await unit(co, (tx, scope) =>
      reserve(tx, scope, {
        sourceType: 'ORDER_LINE',
        lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '1' }],
      }),
    );
    await rejectsCode(
      runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: r2.postingId })),
      'REVERSAL_NOT_ALLOWED',
      'reversal masuk melebihi available',
    );

    // Posting campuran pada pool yang sama, lokasi berbeda: dibalik utuh (urutan terbalik).
    const locB = randomUUID();
    await admin.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, 'RAK-B', 'Rak B', $5)`,
      [locB, co.tenantId, co.companyId, co.w2, co.userId],
    );
    const mixed = await runPost(
      co,
      req([
        {
          warehouseId: co.w2,
          skuId: co.skus[1],
          movementType: 'ADJUSTMENT_IN',
          quantity: '5',
          unitCost: '10',
        },
        {
          warehouseId: co.w2,
          locationId: locB,
          skuId: co.skus[1],
          movementType: 'ADJUSTMENT_IN',
          quantity: '1',
        },
      ]),
    );
    const out2 = await runPost(
      co,
      req([
        { warehouseId: co.w2, skuId: co.skus[1], movementType: 'ADJUSTMENT_OUT', quantity: '2' },
        {
          warehouseId: co.w2,
          locationId: locB,
          skuId: co.skus[1],
          movementType: 'ADJUSTMENT_IN',
          quantity: '1',
        },
      ]),
    );
    await runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: out2.postingId }));
    // Masuk dan keluar pada lokasi + SKU yang sama tidak dapat dibalik per baris (DEF-R1A-22).
    const sameLoc = await runPost(
      co,
      req([
        { warehouseId: co.w2, skuId: co.skus[1], movementType: 'ADJUSTMENT_IN', quantity: '1' },
        { warehouseId: co.w2, skuId: co.skus[1], movementType: 'ADJUSTMENT_OUT', quantity: '1' },
      ]),
    );
    await rejectsCode(
      runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: sameLoc.postingId })),
      'REVERSAL_NOT_ALLOWED',
      'reversal masuk+keluar lokasi sama',
    );
    // Posting masuk `mixed` sudah diikuti pengeluaran (out2): tidak dapat dibalik (3.1.14.6).
    await rejectsCode(
      runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: mixed.postingId })),
      'REVERSAL_NOT_ALLOWED',
      'reversal masuk setelah ada keluar',
    );
    // mixed +6, out2 −2 +1, reversal out2 +2 −1, sameLoc +1 −1 → 6 unit, Rp60.
    s = await assertR08(co, co.w2, co.skus[1]);
    assert.equal(s.qty, '6.000000');
    assert.equal(s.value, '60.0000');
  });

  it('AT-WAC-01: ADJUSTMENT_IN dengan/tanpa unitCost, multi-baris satu pool, average per langkah', async () => {
    const co = await companyFixture();
    // Pool baru tanpa unitCost: ditolak (unit cost wajib).
    await rejectsCode(
      runPost(
        co,
        req([
          { warehouseId: co.w1, skuId: co.skus[0], movementType: 'ADJUSTMENT_IN', quantity: '1' },
        ]),
      ),
      'VALIDATION_FAILED',
      'pool baru tanpa unitCost',
    );
    // Baris ganda (gudang, lokasi, SKU, jenis sama) dalam satu posting: ditolak validasi.
    await rejectsCode(
      runPost(
        co,
        req([
          {
            warehouseId: co.w1,
            skuId: co.skus[0],
            movementType: 'ADJUSTMENT_IN',
            quantity: '1',
            unitCost: '1',
          },
          {
            warehouseId: co.w1,
            skuId: co.skus[0],
            movementType: 'ADJUSTMENT_IN',
            quantity: '1',
            unitCost: '1',
          },
        ]),
      ),
      'VALIDATION_FAILED',
      'baris ganda',
    );
    // unitCost lalu masuk tanpa unitCost ke pool yang sama (lokasi berbeda) dalam satu posting (catatan 2).
    const loc2 = randomUUID();
    await admin.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, 'RAK-W', 'Rak W', $5)`,
      [loc2, co.tenantId, co.companyId, co.w1, co.userId],
    );
    const r = await runPost(
      co,
      req([
        {
          warehouseId: co.w1,
          skuId: co.skus[0],
          movementType: 'ADJUSTMENT_IN',
          quantity: '2',
          unitCost: '1.5',
        },
        {
          warehouseId: co.w1,
          locationId: loc2,
          skuId: co.skus[0],
          movementType: 'ADJUSTMENT_IN',
          quantity: '1',
        },
      ]),
    );
    assert.equal(r.lines.length, 2);
    let s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.qty, '3.000000');
    assert.equal(s.value, '4.5000');
    assert.equal(s.avg, '1.50000000');
    // Pool ber-average: unitCost ditolak; tanpa unitCost memakai average.
    await rejectsCode(
      runPost(
        co,
        req([
          {
            warehouseId: co.w1,
            skuId: co.skus[0],
            movementType: 'ADJUSTMENT_IN',
            quantity: '1',
            unitCost: '9',
          },
        ]),
      ),
      'VALIDATION_FAILED',
      'unitCost pada pool ber-average',
    );
    // Keluar 3 lalu masuk 1 dalam satu posting: average_cost_after per langkah (catatan 1).
    await receipt(co, '7', '10', co.w2, co.skus[1]);
    const step = await runPost(
      co,
      req([
        { warehouseId: co.w2, skuId: co.skus[1], movementType: 'ADJUSTMENT_OUT', quantity: '7' },
        { warehouseId: co.w2, skuId: co.skus[1], movementType: 'ADJUSTMENT_IN', quantity: '1' },
      ]),
    );
    const { rows: ledger } = await admin.query(
      `SELECT quantity_delta::text, average_cost_after::text, balance_quantity_after::text, balance_value_after::text
         FROM inventory_cost_ledger WHERE inventory_posting_id = $1 ORDER BY id`,
      [step.postingId],
    );
    assert.deepEqual(
      ledger.map((l) => [l.quantity_delta, l.balance_quantity_after, l.balance_value_after]),
      [
        ['-7.000000', '0.000000', '0.0000'],
        ['1.000000', '1.000000', '1.4286'],
      ],
    );
    assert.equal(
      ledger[0].average_cost_after,
      '1.42857143',
      'average pada langkah keluar = average sebelum stok habis',
    );
    s = await assertR08(co, co.w2, co.skus[1]);
    assert.equal(s.qty, '1.000000');
  });

  it('AT-DET-02: baris campuran di satu lokasi, urutan ledger, dan galat baris pertama', async () => {
    const co = await companyFixture();
    const loc2 = randomUUID();
    await admin.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, 'RAK-2', 'Rak 2', $5)`,
      [loc2, co.tenantId, co.companyId, co.w1, co.userId],
    );
    const line = (movementType, quantity, extra = {}) => ({
      warehouseId: co.w1,
      skuId: co.skus[0],
      movementType,
      quantity,
      ...extra,
    });
    await runPost(co, req([line('ADJUSTMENT_IN', '5', { unitCost: '10' })]));
    const { lines } = await runPost(
      co,
      req([line('ADJUSTMENT_OUT', '4'), line('ADJUSTMENT_IN', '3')]),
    );
    const { rows } = await admin.query(
      `SELECT d.quantity_on_hand::float8 AS q, c.last_cost_ledger_id::text AS last
         FROM inventory_balance_details d
         JOIN inventory_cost_balances c ON c.warehouse_id = d.warehouse_id AND c.sku_id = d.sku_id
        WHERE d.warehouse_id = $1 AND d.sku_id = $2`,
      [co.w1, co.skus[0]],
    );
    assert.deepEqual(rows, [{ q: 4, last: lines[1].costLedgerId }]);
    assert.ok(BigInt(lines[0].costLedgerId) < BigInt(lines[1].costLedgerId), 'urutan baris');

    // SKU kedua ada di lokasi utama saja; kedua baris gagal, galat menyebut yang pertama.
    await runPost(
      co,
      req([
        line('ADJUSTMENT_IN', '9', { skuId: co.skus[1], unitCost: '1' }),
        line('ADJUSTMENT_IN', '9', { locationId: loc2 }),
      ]),
    );
    await assert.rejects(
      runPost(
        co,
        req([
          line('ADJUSTMENT_OUT', '1', { skuId: co.skus[1], locationId: loc2 }),
          line('ADJUSTMENT_OUT', '10', { locationId: loc2 }),
        ]),
      ),
      (e) => e.code === 'INSUFFICIENT_STOCK' && e.details?.skuId === co.skus[1],
    );
  });

  it('AT-DET-01: proyeksi detail per lokasi mengikuti movement; keluar dari lokasi tanpa saldo ditolak', async () => {
    const co = await companyFixture();
    const loc2 = randomUUID();
    await admin.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, 'RAK-2', 'Rak 2', $5)`,
      [loc2, co.tenantId, co.companyId, co.w1, co.userId],
    );
    await runPost(
      co,
      req([
        {
          warehouseId: co.w1,
          skuId: co.skus[0],
          movementType: 'ADJUSTMENT_IN',
          quantity: '3',
          unitCost: '1',
        },
        {
          warehouseId: co.w1,
          locationId: loc2,
          skuId: co.skus[0],
          movementType: 'ADJUSTMENT_IN',
          quantity: '2',
        },
      ]),
    );
    const { rows } = await admin.query(
      `SELECT location_id, quantity_on_hand::text AS q FROM inventory_balance_details
        WHERE warehouse_id = $1 AND sku_id = $2 ORDER BY quantity_on_hand`,
      [co.w1, co.skus[0]],
    );
    assert.deepEqual(
      rows.map((r) => [r.location_id === loc2, r.q]),
      [
        [true, '2.000000'],
        [false, '3.000000'],
      ],
    );
    await rejectsCode(
      runPost(
        co,
        req([
          {
            warehouseId: co.w1,
            locationId: loc2,
            skuId: co.skus[0],
            movementType: 'ADJUSTMENT_OUT',
            quantity: '3',
          },
        ]),
      ),
      'INSUFFICIENT_STOCK',
      'keluar melebihi saldo lokasi',
    );
  });

  it('AT-FUL-11: ISSUE_OUT tanpa lokasi — replay setelah default dipindah, campur lokasi eksplisit', async () => {
    const co = await companyFixture();
    await receipt(co, '10', '100');
    const def = (
      await admin.query(
        `SELECT id FROM warehouse_locations WHERE warehouse_id = $1 AND is_default`,
        [co.w1],
      )
    ).rows[0].id;
    const loc2 = randomUUID();
    await admin.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
          is_default, is_system, created_by) VALUES ($1, $2, $3, $4, 'R2', 'R2', false, false, $5)`,
      [loc2, tenantId, co.companyId, co.w1, co.userId],
    );
    const line = (extra) => ({
      warehouseId: co.w1,
      skuId: co.skus[0],
      movementType: 'ISSUE_OUT',
      quantity: '2',
      ...extra,
    });
    await runPost(
      co,
      req([line({ movementType: 'ADJUSTMENT_IN', quantity: '5', locationId: loc2 })]),
    );
    const issueReq = req([line()], { postingType: 'ISSUE' });
    const first = await runPost(co, issueReq);
    assert.equal(first.lines[0].locationId, def);
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`UPDATE warehouse_locations SET is_default = false WHERE id = $1`, [def]);
      await c.query(`UPDATE warehouse_locations SET is_default = true WHERE id = $1`, [loc2]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const again = await runPost(co, issueReq);
    assert.deepEqual(again.lines, first.lines, 'replay tidak bergantung pada lokasi default');
    // Default baru sudah dipakai baris eksplisit: baris tanpa lokasi memakai lokasi lain.
    const mixed = await runPost(
      co,
      req([line({ locationId: loc2 }), line()], { postingType: 'ISSUE' }),
    );
    assert.deepEqual(mixed.lines.map((l) => l.locationId).sort(), [def, loc2].sort());
    await assertR08(co, co.w1, co.skus[0]);
  });

  it('AT-RSV-07: qty > sisa reservasi ditolak, sebagian diterima (kontrak 11 §5 butir 4)', async () => {
    const co = await companyFixture();
    await receipt(co, '10', '100');
    const [res] = await unit(co, (tx, scope) =>
      reserve(tx, scope, {
        sourceType: 'ORDER_LINE',
        lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '2' }],
      }),
    );
    // Issue 5 dengan reservasi 2: sisanya tidak diambil dari stok bebas (available 8).
    await rejectsCode(
      issue(co, '5', co.w1, co.skus[0], { consumeReservationId: res.reservationId }),
      'CONFLICT',
      'qty melebihi sisa reservasi',
      'RESERVATION_MISMATCH',
    );
    let s = await assertR08(co, co.w1, co.skus[0]);
    assert.deepEqual([s.qty, s.reserved], ['10.000000', '2.000000']);
    await issue(co, '1', co.w1, co.skus[0], { consumeReservationId: res.reservationId });
    s = await assertR08(co, co.w1, co.skus[0]);
    assert.deepEqual([s.qty, s.reserved], ['9.000000', '1.000000']);
    const { rows } = await admin.query(
      `SELECT status, quantity_consumed::text FROM inventory_reservations WHERE id = $1`,
      [res.reservationId],
    );
    assert.deepEqual(rows[0], { status: 'ACTIVE', quantity_consumed: '1.000000' });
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
  it('AT-WAC-02: nilai keluar dibatasi sisa nilai pool (#98 opsi A)', async () => {
    const co = await companyFixture();
    // Kasus issue #98: average 8 desimal membuat ROUND(q × avg, 4) > V.
    await receipt(co, '708832.530932', '71.7876');
    const before = await poolState(co);
    // Reservasi pada sisa stok tetap utuh setelah issue yang dibatasi.
    await unit(co, (tx, scope) =>
      reserve(tx, scope, {
        sourceType: 'ORDER_LINE',
        lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '0.000002' }],
      }),
    );
    const capped = await issue(co, '708832.530929');
    const s = await poolState(co);
    assert.equal(s.qty, '0.000003');
    assert.equal(s.value, '0.0000', 'sisa nilai 0, tidak negatif');
    assert.equal(s.avg, '0.00000000');
    assert.equal(s.reserved, '0.000002');
    assert.equal(s.reserved, s.active_res);
    const { rows } = await admin.query(
      `SELECT value_delta::text, unit_cost::text FROM inventory_cost_ledger
        WHERE company_id = $1 AND value_delta < 0`,
      [co.companyId],
    );
    assert.deepEqual(
      rows.map((r) => r.value_delta),
      [`-${before.value}`],
      'nilai keluar = seluruh sisa nilai',
    );
    assert.equal(rows[0].unit_cost, before.avg, 'unit_cost = average sebelum issue');
    const ev = await admin.query(
      `SELECT payload FROM outbox_events
        WHERE company_id = $1 AND event_type = 'inventory.cost.updated'
        ORDER BY id DESC LIMIT 1`,
      [co.companyId],
    );
    assert.equal(ev.rows[0].payload.payload.averageCostBefore, before.avg);
    assert.equal(ev.rows[0].payload.payload.averageCostAfter, '0.00000000');
    await assertR08(co, co.w1, co.skus[0]);

    // Reversal atas issue yang dibatasi: nilai persis (3.1.14.6), pool kembali.
    await runPost(co, req([], { postingType: 'REVERSAL', reversalOfPostingId: capped.postingId }));
    const back = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(back.qty, before.qty);
    assert.equal(back.value, before.value);
    assert.equal(back.avg, before.avg);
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
    assert.equal(s.reserved, s.active_res);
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
    assert.equal(s.reserved, s.active_res);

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
    assert.equal(s.reserved, s.active_res);
  });

  it('AT-RSV-06: getAvailability hanya gudang PHYSICAL, sellable, ACTIVE', async () => {
    const co = await companyFixture();
    await receipt(co, '2', '20', co.w1);
    await receipt(co, '3', '30', co.w2);
    // Gudang INACTIVE dengan baris saldo nol; pool IN_TRANSIT dengan saldo (disisipkan langsung).
    const w3 = randomUUID();
    await admin.query(
      `WITH w AS (INSERT INTO warehouses (id, tenant_id, company_id, code, name, created_by)
                  VALUES ($1, $2, $3, 'W3', 'W3', $4) RETURNING id)
       INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, is_default, created_by)
       SELECT $5, $2, $3, w.id, 'MAIN', 'Main', true, $4 FROM w`,
      [w3, co.tenantId, co.companyId, co.userId, randomUUID()],
    );
    await admin.query(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id, quantity_on_hand)
       VALUES ($1, $2, $3, $4, $5, 0), ($6, $2, $3, $7, $5, 4)`,
      [randomUUID(), co.tenantId, co.companyId, w3, co.skus[0], randomUUID(), co.transit],
    );
    await admin.query(`UPDATE warehouses SET status = 'INACTIVE' WHERE id = $1`, [w3]);
    const all = await unit(co, (tx) => getAvailability(tx, { skuIds: [co.skus[0]] }));
    assert.deepEqual(new Set(all.map((r) => r.warehouseId)), new Set([co.w1, co.w2]));
    await admin.query(`UPDATE warehouses SET is_sellable = false WHERE id = $1`, [co.w2]);
    const after = await unit(co, (tx) => getAvailability(tx, { skuIds: [co.skus[0]] }));
    assert.deepEqual(
      after.map((r) => r.warehouseId),
      [co.w1],
    );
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

  it('AT-RSV-08: variasi huruf UUID tidak menggandakan konsumsi reservasi (B2 review #97)', async () => {
    const co = await companyFixture();
    const l2 = randomUUID();
    await admin.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, 'L2', 'L2', $5)`,
      [l2, co.tenantId, co.companyId, co.w1, co.userId],
    );
    await runPost(
      co,
      req([
        {
          warehouseId: co.w1,
          skuId: co.skus[0],
          movementType: 'ADJUSTMENT_IN',
          quantity: '5',
          unitCost: '1',
        },
        {
          warehouseId: co.w1,
          locationId: l2,
          skuId: co.skus[0],
          movementType: 'ADJUSTMENT_IN',
          quantity: '5',
        },
      ]),
    );
    const reserveOne = () =>
      unit(co, (tx, scope) =>
        reserve(tx, scope, {
          sourceType: 'ORDER_LINE',
          lines: [{ sourceId: randomUUID(), skuId: co.skus[0], warehouseId: co.w1, qty: '5' }],
        }),
      );
    const [r] = await reserveOne();
    await reserveOne(); // reservasi order lain (S), available kini 0
    await rejectsCode(
      runPost(
        co,
        req(
          [
            {
              warehouseId: co.w1,
              skuId: co.skus[0],
              movementType: 'ISSUE_OUT',
              quantity: '5',
              consumeReservationId: r.reservationId,
            },
            {
              warehouseId: co.w1.toUpperCase(),
              locationId: l2.toUpperCase(),
              skuId: co.skus[0].toUpperCase(),
              movementType: 'ISSUE_OUT',
              quantity: '5',
              consumeReservationId: r.reservationId.toUpperCase(),
            },
          ],
          { postingType: 'ISSUE' },
        ),
      ),
      'CONFLICT', // qty > sisa reservasi (kontrak 11 §5 butir 4)
      'konsumsi reservasi yang sama dua kali',
      'RESERVATION_MISMATCH',
    );
    const s = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(s.reserved, '10.000000');
    assert.equal(s.reserved, s.active_res);
    // Id huruf besar tetap diterima untuk posting yang sah.
    const ok = await runPost(
      co,
      req(
        [
          {
            warehouseId: co.w1.toUpperCase(),
            skuId: co.skus[0].toUpperCase(),
            movementType: 'ISSUE_OUT',
            quantity: '5',
            consumeReservationId: r.reservationId.toUpperCase(),
          },
        ],
        { postingType: 'ISSUE' },
      ),
    );
    assert.equal(ok.lines[0].warehouseId, co.w1);
    const after = await assertR08(co, co.w1, co.skus[0]);
    assert.equal(after.reserved, '5.000000');
    assert.equal(after.reserved, after.active_res);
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
      correlationId: CORRELATION_ID,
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
