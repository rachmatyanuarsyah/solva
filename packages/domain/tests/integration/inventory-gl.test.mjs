/**
 * R1a S3b PR 2a — port produksi Accounting untuk mesin posting inventory
 * (kontrak R1a `04` §5.1, §5.6; `06` §5.1; 15-akuntansi P-12/P-13).
 *
 *   AT-POST-01b  RECEIPT ditolak ACCOUNT_MAPPING_MISSING (POSTING_TYPE_NOT_AVAILABLE);
 *                ADJUSTMENT tanpa pengesahan → POLICY_APPROVAL_REQUIRED; akuntansi
 *                company belum ter-provision → ACCOUNTING_NOT_PROVISIONED; tanpa baris.
 *   AT-GL-01     Satu posting ADJUSTMENT masuk + keluar → dua jurnal: P-12 (Debit
 *                INVENTORY per gudang / Kredit INVENTORY_ADJUSTMENT) dan P-13 (sebaliknya),
 *                dua gl link, periode efektif = periode jurnal, total = Σ|valueDelta|.
 *   AT-GL-02     fallbackUnitCost dipakai hanya bila pool belum punya riwayat biaya;
 *                bersama unitCost → VALIDATION_FAILED.
 *   AT-GL-03     Posting bernilai 0 (pool average 0) → link NO_GL_IMPACT tanpa jurnal.
 *   AT-INV-24    (S3b) Gagal setelah insert jurnal → rollback penuh (movement, jurnal,
 *                link, outbox); ulang key sama berhasil.
 *   AT-POST-10   Reversal posting ADJUSTMENT membalik setiap jurnal asal (P-12 dan P-13),
 *                sisi dan nilai baris terbalik persis; asal NO_GL_IMPACT → NO_GL_IMPACT (10b).
 *   AT-GL-04     Mapping INVENTORY_ADJUSTMENT hilang → ACCOUNT_MAPPING_MISSING setelah movement
 *                ditulis, rollback penuh.
 *   AT-GL-05     Dua gudang satu purpose: baris INVENTORY per gudang, INVENTORY_ADJUSTMENT
 *                tanpa gudang; STOCK_COUNT memakai jalur yang sama.
 *   AT-GL-06     REVERSAL: asal tidak ada → NOT_FOUND; asal REVERSAL → REVERSAL_NOT_ALLOWED;
 *                asal RECEIPT → POSTING_TYPE_NOT_AVAILABLE; OPENING_BALANCE ditolak; ISSUE (S7a) → P-03,
 *                reversal-nya ditolak.
 *
 * DB sekali pakai (kontrak 04 §8).
 *   DATABASE_URL=... APP_DATABASE_URL=... pnpm --filter @solva/domain test:inventory:gl
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  configurePolicyGate,
  ensureCompanyWarehouses,
  postInventory,
  runInventoryUnit,
  seedRegistry,
  STRICT_POLICY_GATE,
} from '../../dist/index.js';
import { createInventoryPoster, PRODUCTION_PORTS } from '../../dist/testing.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_ID = randomUUID();

function ctxOf(co) {
  return {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId: co.userId,
    tenantId: co.tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(),
    platformRoles: new Set(),
    mfaSatisfied: true,
  };
}

async function run(co, request, poster = postInventory) {
  const ctx = ctxOf(co);
  return runInventoryUnit(pool, ctx, (tx) =>
    poster(
      tx,
      {
        tenantId: co.tenantId,
        companyId: co.companyId,
        userId: co.userId,
        correlationId: ctx.correlationId,
      },
      request,
    ),
  );
}

async function rejectsCode(promise, code, message, detail) {
  await assert.rejects(promise, (err) => {
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    for (const [k, v] of Object.entries(detail ?? {}))
      assert.equal(err.details?.[k], v, `${message}: detail ${k}`);
    return true;
  });
}

async function companyFixture({ approve = true, provision = true } = {}) {
  const companyId = randomUUID();
  const userId = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT GL ${companyId.slice(0, 8)}`, userId],
    );
    if (provision) {
      await c.query(`SELECT accounting_provision_company($1, $2, $3)`, [
        tenantId,
        companyId,
        userId,
      ]);
    }
    if (approve) {
      await c.query(
        `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
           approved_by, signer_title, build_ref, checklist_ref, created_by)
         SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
           FROM posting_policy_versions v WHERE v.version_no = 1`,
        [randomUUID(), tenantId, companyId, userId],
      );
    }
    const wh = await ensureCompanyWarehouses(c, { tenantId, companyId, createdBy: userId });
    const uom = randomUUID();
    const prod = randomUUID();
    await c.query(
      `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
      [uom, tenantId, companyId, userId],
    );
    await c.query(
      `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
       VALUES ($1, $2, $3, 'Kopi', 'kopi', 'ACTIVE', $4)`,
      [prod, tenantId, companyId, userId],
    );
    const skus = [];
    for (let i = 0; i < 2; i += 1) {
      const sku = randomUUID();
      await c.query(
        `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'ACTIVE', $7)`,
        [sku, tenantId, companyId, prod, `G-${i}`, uom, userId],
      );
      skus.push(sku);
    }
    const w2 = randomUUID();
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'W2', 'W2', $4)`,
      [w2, tenantId, companyId, userId],
    );
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name, is_default, created_by)
       VALUES ($1, $2, $3, $4, 'MAIN', 'Main', true, $5)`,
      [randomUUID(), tenantId, companyId, w2, userId],
    );
    await c.query('COMMIT');
    return { tenantId, companyId, userId, w1: wh.defaultWarehouseId, w2, skus };
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const adj = (lines, extra = {}) => ({
  postingType: 'ADJUSTMENT',
  sourceType: 'INVENTORY_ADJUSTMENT',
  sourceId: randomUUID(),
  idempotencyKey: randomUUID(),
  documentDate: today(),
  occurredAt: new Date().toISOString(),
  lines,
  ...extra,
});
const reversalOf = (postingId) => ({
  postingType: 'REVERSAL',
  sourceType: 'INVENTORY_POSTING_REVERSAL',
  sourceId: randomUUID(),
  idempotencyKey: randomUUID(),
  documentDate: today(),
  occurredAt: new Date().toISOString(),
  lines: [],
  reversalOfPostingId: postingId,
});
const inLine = (co, sku, quantity, extra = {}) => ({
  warehouseId: co.w1,
  skuId: co.skus[sku],
  movementType: 'ADJUSTMENT_IN',
  quantity,
  ...extra,
});
const outLine = (co, sku, quantity) => ({
  warehouseId: co.w1,
  skuId: co.skus[sku],
  movementType: 'ADJUSTMENT_OUT',
  quantity,
});

async function count(table, companyId) {
  const { rows } = await admin.query(
    `SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`,
    [companyId],
  );
  return rows[0].n;
}

/** Jurnal dan baris per purpose untuk satu posting inventory. */
async function journalsOf(co, postingId) {
  const { rows } = await admin.query(
    `SELECT l.posting_purpose, l.journal_entry_id, l.skip_reason,
            e.journal_number, e.effective_period_id, e.reversal_of_entry_id,
            (SELECT json_agg(json_build_object('purpose', jl.posting_purpose_line, 'code', a.code,
                    'debit', jl.debit::text, 'credit', jl.credit::text, 'warehouseId', jl.warehouse_id)
                    ORDER BY jl.line_no)
               FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
              WHERE jl.journal_entry_id = e.id) AS lines
       FROM inventory_posting_gl_links l
       LEFT JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE l.inventory_posting_id = $1 AND l.company_id = $2
      ORDER BY l.posting_purpose`,
    [postingId, co.companyId],
  );
  return rows;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 6 });
  pool = new Pool({ connectionString: APP_URL, max: 10 });
  configurePolicyGate(STRICT_POLICY_GATE);
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  await admin.query(
    `INSERT INTO plans (id, code, name) VALUES ($1, $2, 'S3b') ON CONFLICT DO NOTHING`,
    [PLAN_ID, `S3B-${PLAN_ID.slice(0, 6)}`],
  );
  tenantId = randomUUID();
  await admin.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `gl-${tenantId.slice(0, 8)}`, PLAN_ID],
  );
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S3b port produksi P-12/P-13', () => {
  it('AT-POST-01b: jenis belum didukung, tanpa pengesahan, tanpa akuntansi → ditolak tanpa baris', async () => {
    const co = await companyFixture();
    await rejectsCode(
      run(co, {
        ...adj([
          {
            warehouseId: co.w1,
            skuId: co.skus[0],
            movementType: 'OPENING_IN',
            quantity: '1',
            inValue: '10',
          },
        ]),
        postingType: 'OPENING_BALANCE',
      }),
      'ACCOUNT_MAPPING_MISSING',
      'OPENING_BALANCE',
      { reason: 'POSTING_TYPE_NOT_AVAILABLE' },
    );
    const unapproved = await companyFixture({ approve: false });
    await rejectsCode(
      run(unapproved, adj([inLine(unapproved, 0, '1', { fallbackUnitCost: '10' })])),
      'POLICY_APPROVAL_REQUIRED',
      'tanpa pengesahan',
    );
    const bare = await companyFixture({ approve: true, provision: false });
    await rejectsCode(
      run(bare, adj([inLine(bare, 0, '1', { fallbackUnitCost: '10' })])),
      'ACCOUNT_MAPPING_MISSING',
      'tanpa akuntansi',
      { reason: 'ACCOUNTING_NOT_PROVISIONED' },
    );
    for (const x of [co, unapproved, bare]) {
      assert.equal(await count('inventory_postings', x.companyId), 0);
      assert.equal(await count('journal_entries', x.companyId), 0);
    }
  });

  it('AT-GL-01: masuk + keluar dalam satu posting → jurnal P-12 dan P-13', async () => {
    const co = await companyFixture();
    await run(co, adj([inLine(co, 0, '10', { fallbackUnitCost: '1500' })]));
    const r = await run(
      co,
      adj([outLine(co, 0, '4'), inLine(co, 1, '3', { fallbackUnitCost: '2000.5' })]),
    );
    const js = await journalsOf(co, r.postingId);
    assert.deepEqual(
      js.map((j) => j.posting_purpose),
      ['P-12', 'P-13'],
    );
    const [p12, p13] = js;
    assert.ok(p12.journal_entry_id && p13.journal_entry_id);
    assert.equal(p12.effective_period_id, r.effectivePeriodId);
    // P-12: Debit 1-1400 (INVENTORY, gudang) 6001.5 / Kredit INVENTORY_ADJUSTMENT 6001.5
    const debit12 = p12.lines.find((l) => Number(l.debit) > 0);
    const credit12 = p12.lines.find((l) => Number(l.credit) > 0);
    assert.equal(debit12.purpose, 'INVENTORY');
    assert.equal(debit12.warehouseId, co.w1);
    assert.equal(Number(debit12.debit), 6001.5);
    assert.equal(credit12.purpose, 'INVENTORY_ADJUSTMENT');
    assert.equal(Number(credit12.credit), 6001.5);
    // P-13: Debit INVENTORY_ADJUSTMENT 6000 / Kredit INVENTORY 6000 (4 × 1500)
    const debit13 = p13.lines.find((l) => Number(l.debit) > 0);
    const credit13 = p13.lines.find((l) => Number(l.credit) > 0);
    assert.equal(debit13.purpose, 'INVENTORY_ADJUSTMENT');
    assert.equal(Number(debit13.debit), 6000);
    assert.equal(credit13.purpose, 'INVENTORY');
    assert.equal(Number(credit13.credit), 6000);
    const sumValue = r.lines.reduce((s, l) => s + Math.abs(Number(l.valueDelta)), 0);
    assert.equal(sumValue, 12001.5);
  });

  it('AT-GL-02: fallbackUnitCost hanya untuk pool tanpa riwayat biaya', async () => {
    const co = await companyFixture();
    const first = await run(co, adj([inLine(co, 0, '2', { fallbackUnitCost: '100' })]));
    assert.equal(first.lines[0].valueDelta, '200.0000');
    // Pool kini punya riwayat: fallback diabaikan, nilai = average (100).
    const second = await run(co, adj([inLine(co, 0, '1', { fallbackUnitCost: '999' })]));
    assert.equal(second.lines[0].valueDelta, '100.0000');
    await rejectsCode(
      run(co, adj([inLine(co, 1, '1', { fallbackUnitCost: '1', unitCost: '1' })])),
      'VALIDATION_FAILED',
      'fallback + unitCost',
    );
    await rejectsCode(
      run(co, adj([inLine(co, 1, '1')])),
      'VALIDATION_FAILED',
      'pool tanpa riwayat, tanpa nilai',
    );
  });

  it('AT-GL-03: posting bernilai 0 → NO_GL_IMPACT tanpa jurnal', async () => {
    const co = await companyFixture();
    const r = await run(co, adj([inLine(co, 0, '5', { fallbackUnitCost: '0' })]));
    const js = await journalsOf(co, r.postingId);
    assert.equal(js.length, 1);
    assert.equal(js[0].posting_purpose, 'P-12');
    assert.equal(js[0].journal_entry_id, null);
    assert.equal(js[0].skip_reason, 'NO_GL_IMPACT');
    assert.equal(await count('journal_entries', co.companyId), 0);
  });

  it('AT-INV-24 (S3b): gagal setelah insert jurnal → rollback penuh; ulang key sama berhasil', async () => {
    const co = await companyFixture();
    const failing = createInventoryPoster({
      ...PRODUCTION_PORTS,
      async writeInventoryJournal(tx, input) {
        await PRODUCTION_PORTS.writeInventoryJournal(tx, input);
        throw new Error('gagal setelah insert jurnal (uji)');
      },
    });
    const request = adj([inLine(co, 0, '3', { fallbackUnitCost: '50' })]);
    await assert.rejects(run(co, request, failing), /gagal setelah insert jurnal/);
    for (const t of [
      'inventory_postings',
      'inventory_movements',
      'inventory_posting_gl_links',
      'journal_entries',
      'outbox_events',
    ]) {
      assert.equal(await count(t, co.companyId), 0, `${t} kosong setelah rollback`);
    }
    const ok = await run(co, request);
    assert.equal(ok.replayed, false);
    assert.equal(await count('journal_entries', co.companyId), 1);
  });

  it('AT-POST-10: reversal ADJUSTMENT membalik jurnal P-12 dan P-13', async () => {
    const co = await companyFixture();
    await run(co, adj([inLine(co, 0, '10', { fallbackUnitCost: '100' })]));
    const orig = await run(
      co,
      adj([outLine(co, 0, '2'), inLine(co, 1, '4', { fallbackUnitCost: '25' })]),
    );
    const rev = await run(co, {
      postingType: 'REVERSAL',
      sourceType: 'INVENTORY_POSTING_REVERSAL',
      sourceId: randomUUID(),
      idempotencyKey: randomUUID(),
      documentDate: today(),
      occurredAt: new Date().toISOString(),
      lines: [],
      reversalOfPostingId: orig.postingId,
    });
    const origJ = await journalsOf(co, orig.postingId);
    const revJ = await journalsOf(co, rev.postingId);
    assert.deepEqual(
      revJ.map((j) => j.posting_purpose),
      ['P-12', 'P-13'],
    );
    for (const [i, j] of revJ.entries()) {
      assert.equal(
        j.reversal_of_entry_id,
        origJ[i].journal_entry_id,
        `${j.posting_purpose} membalik asal`,
      );
      const flip = (ls) =>
        ls
          .map((l) => `${l.purpose}|${l.warehouseId ?? ''}|${Number(l.debit)}|${Number(l.credit)}`)
          .sort();
      assert.deepEqual(
        flip(j.lines),
        flip(origJ[i].lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit }))),
        `${j.posting_purpose}: sisi dan nilai terbalik persis`,
      );
    }
  });

  it('AT-POST-10b: reversal atas posting NO_GL_IMPACT → NO_GL_IMPACT', async () => {
    const co = await companyFixture();
    const orig = await run(co, adj([inLine(co, 0, '2', { fallbackUnitCost: '0' })]));
    const rev = await run(co, reversalOf(orig.postingId));
    const revJ = await journalsOf(co, rev.postingId);
    assert.deepEqual(
      revJ.map((j) => `${j.posting_purpose}|${j.skip_reason}`),
      ['P-12|NO_GL_IMPACT'],
    );
    assert.equal(await count('journal_entries', co.companyId), 0);
  });

  it('AT-GL-04: mapping INVENTORY_ADJUSTMENT hilang → ditolak setelah movement, rollback penuh', async () => {
    const co = await companyFixture();
    // Simulasi data rusak (tidak mungkin lewat service): hapus mapping dengan trigger dimatikan.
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
    await rejectsCode(
      run(co, adj([inLine(co, 0, '1', { fallbackUnitCost: '10' })])),
      'ACCOUNT_MAPPING_MISSING',
      'mapping hilang',
      { purpose: 'INVENTORY_ADJUSTMENT' },
    );
    for (const t of [
      'inventory_postings',
      'inventory_movements',
      'journal_entries',
      'outbox_events',
    ])
      assert.equal(await count(t, co.companyId), 0, `${t} kosong`);
  });

  it('AT-GL-05: dua gudang satu purpose; STOCK_COUNT', async () => {
    const co = await companyFixture();
    const r = await run(
      co,
      adj(
        [
          inLine(co, 0, '2', { fallbackUnitCost: '10' }),
          { ...inLine(co, 0, '3', { fallbackUnitCost: '20' }), warehouseId: co.w2 },
        ],
        { postingType: 'STOCK_COUNT', sourceType: 'INVENTORY_STOCK_COUNT' },
      ),
    );
    const [j] = await journalsOf(co, r.postingId);
    assert.equal(j.posting_purpose, 'P-12');
    const inv = j.lines.filter((l) => l.purpose === 'INVENTORY');
    assert.deepEqual(
      inv.map((l) => `${l.warehouseId}|${Number(l.debit)}`).sort(),
      [`${co.w1}|20`, `${co.w2}|60`].sort(),
    );
    const adjLine = j.lines.find((l) => l.purpose === 'INVENTORY_ADJUSTMENT');
    assert.equal(adjLine.warehouseId, null);
    assert.equal(Number(adjLine.credit), 80);
  });

  it('AT-GL-06: reversal dan jenis posting yang tidak didukung ditolak tanpa baris', async () => {
    const co = await companyFixture();
    await rejectsCode(run(co, reversalOf(randomUUID())), 'NOT_FOUND', 'asal tidak ada');
    // Posting OPENING_BALANCE dibuat lewat port uji (jalur S10 belum ada di produksi).
    const testPoster = createInventoryPoster({
      resolvePostingPeriod: async (tx, { scope }) =>
        (
          await tx.query(
            `SELECT id FROM accounting_periods WHERE tenant_id = $1 AND company_id = $2
               AND start_date <= current_date ORDER BY start_date DESC LIMIT 1`,
            [scope.tenantId, scope.companyId],
          )
        ).rows[0].id,
      writeInventoryJournal: async () => [
        { postingPurpose: 'P-12', journalEntryId: null, skipReason: 'NO_GL_IMPACT' },
      ],
    });
    const opening = await run(
      co,
      {
        ...adj([
          {
            warehouseId: co.w1,
            skuId: co.skus[0],
            movementType: 'OPENING_IN',
            quantity: '1',
            inValue: '5',
          },
        ]),
        postingType: 'OPENING_BALANCE',
      },
      testPoster,
    );
    await rejectsCode(
      run(co, reversalOf(opening.postingId)),
      'ACCOUNT_MAPPING_MISSING',
      'reversal OPENING_BALANCE',
      { reason: 'POSTING_TYPE_NOT_AVAILABLE' },
    );
    const firstRev = await run(co, reversalOf(opening.postingId), testPoster);
    const before = await count('inventory_postings', co.companyId);
    await rejectsCode(
      run(co, reversalOf(firstRev.postingId)),
      'REVERSAL_NOT_ALLOWED',
      'reversal atas reversal',
    );
    for (const [movementType, postingType, extra] of [
      ['OPENING_IN', 'OPENING_BALANCE', { inValue: '1' }],
    ]) {
      await rejectsCode(
        run(co, {
          ...adj([
            { warehouseId: co.w1, skuId: co.skus[0], movementType, quantity: '1', ...extra },
          ]),
          postingType,
        }),
        'ACCOUNT_MAPPING_MISSING',
        postingType,
        { reason: 'POSTING_TYPE_NOT_AVAILABLE' },
      );
    }
    assert.equal(await count('inventory_postings', co.companyId), before, 'tanpa baris baru');
  });

  it('AT-GL-07: ISSUE dua gudang → satu P-03 per posting; reversal ISSUE ditolak', async () => {
    const co = await companyFixture();
    await run(
      co,
      adj([
        inLine(co, 0, '10', { fallbackUnitCost: '1500' }),
        { ...inLine(co, 0, '4', { fallbackUnitCost: '1000' }), warehouseId: co.w2 },
      ]),
    );
    const issue = await run(co, {
      ...adj([
        { warehouseId: co.w1, skuId: co.skus[0], movementType: 'ISSUE_OUT', quantity: '2' },
        { warehouseId: co.w2, skuId: co.skus[0], movementType: 'ISSUE_OUT', quantity: '1' },
      ]),
      postingType: 'ISSUE',
    });
    const { rows } = await admin.query(
      `SELECT l.posting_purpose, jl.posting_purpose_line AS purpose, jl.debit::float8 AS debit,
              jl.credit::float8 AS credit, jl.warehouse_id
         FROM inventory_posting_gl_links l JOIN journal_lines jl
           ON jl.journal_entry_id = l.journal_entry_id
        WHERE l.inventory_posting_id = $1 ORDER BY jl.credit`,
      [issue.postingId],
    );
    assert.deepEqual(rows, [
      { posting_purpose: 'P-03', purpose: 'COGS', debit: 4000, credit: 0, warehouse_id: null },
      {
        posting_purpose: 'P-03',
        purpose: 'INVENTORY',
        debit: 0,
        credit: 1000,
        warehouse_id: co.w2,
      },
      {
        posting_purpose: 'P-03',
        purpose: 'INVENTORY',
        debit: 0,
        credit: 3000,
        warehouse_id: co.w1,
      },
    ]);
    await rejectsCode(
      run(co, reversalOf(issue.postingId)),
      'ACCOUNT_MAPPING_MISSING',
      'reversal ISSUE',
      { reason: 'POSTING_TYPE_NOT_AVAILABLE' },
    );
  });
});
