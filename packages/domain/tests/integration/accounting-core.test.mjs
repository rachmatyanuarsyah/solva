/**
 * R1a S6a — mesin jurnal SYSTEM, periode, gerbang kebijakan, provisioning akuntansi
 * (kontrak docs/contracts/r1a/06-erd-akuntansi.md §4–§6, §9).
 *
 *   AT-ACC-01  provisionTenant membentuk COA, kas/bank, mapping wajib, periode;
 *              verifyProvisionedTenant memeriksanya.
 *   AT-ACC-04  Gerbang: tanpa pengesahan → POLICY_APPROVAL_REQUIRED (posting dan reversal);
 *              PRE_SIGNOFF_TEST hanya diterima bila dikonfigurasi; pra-pengesahan versi baru.
 *   AT-ACC-05  Mesin jurnal: seimbang, nomor berurutan, replay, IDEMPOTENCY_CONFLICT,
 *              ACCOUNT_MAPPING_MISSING tanpa sisa, SKIPPED, override gudang, dimensi kas/bank.
 *   AT-ACC-06  Pembulatan ≤ 1 → ROUNDING_DIFFERENCE; > 1 → ROUNDING_EXCEEDED tanpa sisa.
 *   AT-ACC-08  Periode dibentuk sekali walau paralel; sebelum first_period_start ditolak;
 *              posting pertama mengunci tahun buku.
 *   AT-ACC-10  Reversal SYSTEM: baris terbalik, sekali, replay, purpose wajib sama,
 *              reversal atas reversal ditolak.
 *   AT-ACC-14  Provisioning tenant kedua ditolak POLICY_REVIEW_REQUIRED selama versi aktif
 *              belum ACCOUNTANT_REVIEWED; tenant yang sudah ada tidak terhalang.
 *
 * Data sintetis. Prasyarat: migration 0001…0012, role app_rw.
 */
/* global process, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  assertPolicyApproved,
  configurePolicyGate,
  ensureCompanyWarehouses,
  lockMappingKeyForChange,
  postSystemJournal,
  provisionTenant,
  readPolicyGateConfig,
  resolvePeriod,
  reverseSystemJournal,
  runInventoryUnit,
  seedRegistry,
  STRICT_POLICY_GATE,
  verifyProvisionedTenant,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_CODE = `ACC_${randomUUID().slice(0, 8)}`;

async function setReviewed(reviewed) {
  await admin.query(
    `UPDATE posting_policy_versions
        SET review_status = $1,
            accountant_name = coalesce(accountant_name, 'Akuntan Sintetis (uji)'),
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = coalesce(accountant_report_ref, 'test-fixture')
      WHERE version_no = 1`,
    [reviewed ? 'ACCOUNTANT_REVIEWED' : 'NOT_REVIEWED'],
  );
}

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

/** Satu unit kerja sebagai app_rw dengan konteks company. */
async function unit(co, fn) {
  const ctx = ctxOf(co);
  return runInventoryUnit(pool, ctx, (tx) =>
    fn(tx, {
      tenantId: co.tenantId,
      companyId: co.companyId,
      userId: co.userId,
      correlationId: ctx.correlationId,
    }),
  );
}

async function rejectsCode(promise, code, message, detail) {
  await assert.rejects(promise, (err) => {
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    if (detail) {
      for (const [k, v] of Object.entries(detail))
        assert.equal(err.details?.[k], v, `${message}: detail ${k}`);
    }
    return true;
  });
}

async function companyFixture({ approve = true, firstPeriod = '2026-12-01' } = {}) {
  const companyId = randomUUID();
  const userId = randomUUID();
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT ACC ${companyId.slice(0, 8)}`, userId],
    );
    const wh = await ensureCompanyWarehouses(client, { tenantId, companyId, createdBy: userId });
    await client.query(`SELECT accounting_provision_company($1, $2, $3, $4::date)`, [
      tenantId,
      companyId,
      userId,
      firstPeriod,
    ]);
    if (approve) await approveCompany(client, companyId, userId, 'INTERNAL');
    await client.query('COMMIT');
    return { tenantId, companyId, userId, warehouseId: wh.defaultWarehouseId };
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

async function approveCompany(client, companyId, userId, kind, versionNo = 1) {
  await client.query(
    `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
       approved_by, signer_title, build_ref, checklist_ref, created_by)
     SELECT $1, $2, $3, v.id, $4, $5, 'Direktur', 'test', 'C.1 sintetis', $5
       FROM posting_policy_versions v WHERE v.version_no = $6`,
    [randomUUID(), tenantId, companyId, kind, userId, versionNo],
  );
}

const sources = () => ({ sourceType: 'TEST_DOC', sourceId: randomUUID() });

/** User sintetis untuk owner provisioning (FK tenant_memberships → users). */
async function syntheticUser() {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [id, `acc-${id.slice(0, 8)}@example.test`],
  );
  return id;
}

async function post(co, input) {
  return unit(co, async (tx, scope) => {
    const p = await resolvePeriod(tx, scope, {
      mode: 'CURRENT',
      postedAt: new Date('2026-12-15T03:00:00Z'),
    });
    return postSystemJournal(tx, scope, {
      postingPurpose: 'P-12',
      documentDate: '2026-12-15',
      description: 'Uji jurnal',
      effectivePeriodId: p.periodId,
      ...input,
    });
  });
}

async function linesOf(entryId) {
  const { rows } = await admin.query(
    `SELECT a.code, l.debit::text, l.credit::text, l.posting_purpose_line, l.cash_bank_account_id, l.warehouse_id
       FROM journal_lines l JOIN accounts a ON a.id = l.account_id
      WHERE l.journal_entry_id = $1 ORDER BY l.line_no`,
    [entryId],
  );
  return rows;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 8 });
  await setReviewed(true);
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await seedRegistry(client);
    await client.query(
      `INSERT INTO plans (id, code, name, status, limits) VALUES (gen_random_uuid(), $1, $1, 'ACTIVE', '{}'::jsonb)`,
      [PLAN_CODE],
    );
    tenantId = randomUUID();
    await client.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       SELECT $1, $2, $2, id, 'ACTIVE' FROM plans WHERE code = $3`,
      [tenantId, `acc-${tenantId.slice(0, 8)}`, PLAN_CODE],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
});

after(async () => {
  configurePolicyGate(STRICT_POLICY_GATE);
  await setReviewed(true).catch(() => {});
  await pool?.end();
  await admin?.end();
});

describe('S6a mesin jurnal', () => {
  it('AT-ACC-01: provisionTenant membentuk akuntansi company', async () => {
    const slug = `acc-prov-${randomUUID().slice(0, 8)}`;
    const res = await provisionTenant(admin, {
      idempotencyKey: randomUUID(),
      slug,
      tenantName: slug,
      planCode: PLAN_CODE,
      company: { legalName: `PT ${slug}`, displayName: slug, fiscalYearStartMonth: 7 },
      owner: { userId: await syntheticUser() },
      storefront: { name: slug, subdomain: slug },
      correlationId: randomUUID(),
    });
    const c = await admin.connect();
    try {
      assert.deepEqual(await verifyProvisionedTenant(c, res.tenantId), []);
    } finally {
      c.release();
    }
    const { rows } = await admin.query(
      `SELECT (SELECT count(*) FROM accounts WHERE company_id = $1)::int AS a,
              (SELECT count(*) FROM account_mappings WHERE company_id = $1 AND valid_to IS NULL)::int AS m,
              (SELECT count(*) FROM cash_bank_accounts WHERE company_id = $1)::int AS cb,
              (SELECT max(end_date)::text FROM accounting_periods WHERE company_id = $1) AS fy_end`,
      [res.companyId],
    );
    assert.equal(rows[0].a, 54);
    assert.equal(rows[0].m, 18);
    assert.equal(rows[0].cb, 2);
    // Tahun buku Juli: periode sampai 30 Juni berikutnya (atau tahun ini bila sebelum Juli).
    assert.match(rows[0].fy_end, /-06-30$/);
  });

  it('AT-ACC-05: posting seimbang, nomor berurutan, replay, konflik, kas/bank, override gudang', async () => {
    const co = await companyFixture();
    const src = sources();
    const input = {
      ...src,
      documentTotal: '250000',
      anchorSide: 'DEBIT',
      lines: [
        { purpose: 'INVENTORY', side: 'DEBIT', amount: '250000', warehouseId: co.warehouseId },
        { purpose: 'INVENTORY_ADJUSTMENT', side: 'CREDIT', amount: '250000' },
      ],
    };
    const r1 = await post(co, input);
    assert.equal(r1.status, 'POSTED');
    assert.match(r1.journalNumber, /^JU-2026-000001$/);
    assert.deepEqual(
      (await linesOf(r1.journalEntryId)).map((l) => `${l.code}:${l.debit}:${l.credit}`),
      ['1-1400:250000.0000:0.0000', '6-2100:0.0000:250000.0000'],
    );
    const replay = await post(co, input);
    assert.deepEqual(replay, { ...r1, status: 'REPLAYED' });
    await rejectsCode(
      post(co, {
        ...input,
        documentTotal: '1',
        lines: [input.lines[0], { ...input.lines[1], amount: '1' }].map((l) => ({
          ...l,
          amount: '1',
        })),
      }),
      'IDEMPOTENCY_CONFLICT',
      'isi beda',
    );

    // Nomor kedua berurutan; baris BANK membawa dimensi kas/bank.
    const { rows: cb } = await admin.query(
      `SELECT id FROM cash_bank_accounts WHERE company_id = $1 AND code = 'BANK-1'`,
      [co.companyId],
    );
    const r2 = await post(co, {
      ...sources(),
      postingPurpose: 'P-01',
      documentTotal: '100',
      anchorSide: 'DEBIT',
      lines: [
        { purpose: 'BANK', side: 'DEBIT', amount: '100', cashBankAccountId: cb[0].id },
        { purpose: 'CUSTOMER_DEPOSIT', side: 'CREDIT', amount: '100' },
      ],
    });
    assert.equal(r2.journalNumber, 'JU-2026-000002');
    const l2 = await linesOf(r2.journalEntryId);
    assert.equal(l2[0].code, '1-1201');
    assert.equal(l2[0].cash_bank_account_id, cb[0].id);

    // Override INVENTORY per gudang dipakai bila ada.
    await admin.query(
      `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, warehouse_id, account_id, version, created_by)
       SELECT gen_random_uuid(), $1, $2, 'INVENTORY', $3, a.id, 1, $4 FROM accounts a
        WHERE a.company_id = $2 AND a.code = '1-1410'`,
      [co.tenantId, co.companyId, co.warehouseId, co.userId],
    );
    const r3 = await post(co, { ...input, ...sources() });
    assert.equal((await linesOf(r3.journalEntryId))[0].code, '1-1410');
  });

  it('AT-ACC-05: perubahan mapping paralel tidak membelokkan posting (review #114 B1)', async () => {
    const co = await companyFixture();
    const accId = async (code) =>
      (
        await admin.query(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [
          co.companyId,
          code,
        ])
      ).rows[0].id;
    await admin.query(
      `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, warehouse_id, account_id, version, created_by)
       VALUES (gen_random_uuid(), $1, $2, 'INVENTORY', $3, $4, 1, $5)`,
      [co.tenantId, co.companyId, co.warehouseId, await accId('1-1410'), co.userId],
    );
    const changer = await admin.connect();
    try {
      await changer.query('BEGIN');
      // Huruf besar sengaja: kunci dinormalisasi (review #114 R2-1).
      await lockMappingKeyForChange(changer, co.companyId.toUpperCase(), {
        purpose: 'INVENTORY',
        warehouseId: co.warehouseId.toUpperCase(),
      });
      await changer.query(
        `UPDATE account_mappings SET valid_to = now()
          WHERE company_id = $1 AND purpose = 'INVENTORY' AND warehouse_id = $2 AND valid_to IS NULL`,
        [co.companyId, co.warehouseId],
      );
      await changer.query(
        `INSERT INTO account_mappings (id, tenant_id, company_id, purpose, warehouse_id, account_id, version, created_by)
         VALUES (gen_random_uuid(), $1, $2, 'INVENTORY', $3, $4, 2, $5)`,
        [co.tenantId, co.companyId, co.warehouseId, await accId('1-1600'), co.userId],
      );
      const pending = post(co, {
        ...sources(),
        documentTotal: '3',
        anchorSide: 'DEBIT',
        lines: [
          { purpose: 'INVENTORY', side: 'DEBIT', amount: '3', warehouseId: co.warehouseId },
          { purpose: 'INVENTORY_ADJUSTMENT', side: 'CREDIT', amount: '3' },
        ],
      });
      await new Promise((r) => setTimeout(r, 300));
      await changer.query('COMMIT');
      const r = await pending;
      assert.equal(
        (await linesOf(r.journalEntryId))[0].code,
        '1-1600',
        'akun versi baru, bukan default',
      );
    } finally {
      await changer.query('ROLLBACK').catch(() => {});
      changer.release();
    }
    await rejectsCode(
      post(co, {
        ...sources(),
        documentTotal: '1',
        anchorSide: 'DEBIT',
        lines: [
          { purpose: 'INVENTORY', side: 'DEBIT', amount: '1' },
          { purpose: 'INVENTORY_ADJUSTMENT', side: 'CREDIT', amount: '1' },
        ],
      }),
      'INTERNAL_ERROR',
      'INVENTORY tanpa gudang (P3)',
    );
  });

  it('AT-ACC-05: mapping hilang tanpa sisa; semua nol → SKIPPED', async () => {
    const co = await companyFixture();
    await rejectsCode(
      post(co, {
        ...sources(),
        documentTotal: '10',
        anchorSide: 'DEBIT',
        lines: [
          { purpose: 'INVENTORY_IN_TRANSIT', side: 'DEBIT', amount: '10' },
          { purpose: 'INVENTORY', side: 'CREDIT', amount: '10', warehouseId: co.warehouseId },
        ],
      }),
      'ACCOUNT_MAPPING_MISSING',
      'purpose R1b belum dipetakan',
      { purpose: 'INVENTORY_IN_TRANSIT' },
    );
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`,
      [co.companyId],
    );
    assert.equal(rows[0].n, 0);
    const skip = await post(co, {
      ...sources(),
      documentTotal: '0',
      anchorSide: 'DEBIT',
      lines: [
        { purpose: 'INVENTORY', side: 'DEBIT', amount: '0', warehouseId: co.warehouseId },
        { purpose: 'INVENTORY_ADJUSTMENT', side: 'CREDIT', amount: '0.0000' },
      ],
    });
    assert.deepEqual(skip, { status: 'SKIPPED', reason: 'NO_GL_IMPACT' });
  });

  it('AT-ACC-06: pembulatan ≤ 1 ke ROUNDING_DIFFERENCE; > 1 ditolak', async () => {
    const co = await companyFixture();
    const r = await post(co, {
      ...sources(),
      documentTotal: '100',
      anchorSide: 'DEBIT',
      lines: [
        { purpose: 'COGS', side: 'DEBIT', amount: '100' },
        { purpose: 'INVENTORY', side: 'CREDIT', amount: '33.3333', warehouseId: co.warehouseId },
        { purpose: 'INVENTORY', side: 'CREDIT', amount: '33.3333', warehouseId: co.warehouseId },
        { purpose: 'INVENTORY', side: 'CREDIT', amount: '32.5', warehouseId: co.warehouseId },
      ],
    });
    assert.deepEqual(
      (await linesOf(r.journalEntryId)).map(
        (l) => `${l.code}:${l.debit}:${l.credit}:${l.posting_purpose_line}`,
      ),
      [
        '5-1000:100.0000:0.0000:COGS',
        '1-1400:0.0000:99.1666:INVENTORY',
        '8-1900:0.0000:0.8334:ROUNDING_DIFFERENCE',
      ],
    );
    await rejectsCode(
      post(co, {
        ...sources(),
        documentTotal: '100',
        anchorSide: 'DEBIT',
        lines: [
          { purpose: 'COGS', side: 'DEBIT', amount: '100' },
          { purpose: 'INVENTORY', side: 'CREDIT', amount: '98.9999', warehouseId: co.warehouseId },
        ],
      }),
      'INTERNAL_ERROR',
      'selisih > 1',
      { reason: 'ROUNDING_EXCEEDED' },
    );
    await rejectsCode(
      post(co, {
        ...sources(),
        documentTotal: '100',
        anchorSide: 'DEBIT',
        lines: [
          { purpose: 'COGS', side: 'DEBIT', amount: '99' },
          { purpose: 'INVENTORY', side: 'CREDIT', amount: '99', warehouseId: co.warehouseId },
        ],
      }),
      'INTERNAL_ERROR',
      'sisi jangkar ≠ total dokumen',
    );
  });

  it('AT-ACC-04: gerbang kebijakan — INTERNAL, PRE_SIGNOFF_TEST, pra-pengesahan', async () => {
    const co = await companyFixture({ approve: false });
    const input = {
      ...sources(),
      documentTotal: '5',
      anchorSide: 'DEBIT',
      lines: [
        { purpose: 'INVENTORY', side: 'DEBIT', amount: '5', warehouseId: co.warehouseId },
        { purpose: 'INVENTORY_ADJUSTMENT', side: 'CREDIT', amount: '5' },
      ],
    };
    await rejectsCode(post(co, input), 'POLICY_APPROVAL_REQUIRED', 'tanpa pengesahan');
    const c = await admin.connect();
    try {
      await approveCompany(c, co.companyId, co.userId, 'PRE_SIGNOFF_TEST');
    } finally {
      c.release();
    }
    configurePolicyGate(STRICT_POLICY_GATE);
    await rejectsCode(
      post(co, input),
      'POLICY_APPROVAL_REQUIRED',
      'PRE_SIGNOFF_TEST tanpa konfigurasi',
    );
    configurePolicyGate(
      readPolicyGateConfig({
        DEPLOYMENT_ENV: 'staging',
        ACCOUNTING_ALLOW_PRE_SIGNOFF_TEST: 'true',
      }),
    );
    try {
      assert.equal((await post(co, input)).status, 'POSTED');
    } finally {
      configurePolicyGate(STRICT_POLICY_GATE);
    }

    // Versi baru aktif (dalam transaksi yang di-ROLLBACK): hanya company yang pra-mengesahkan lolos.
    const t = await admin.connect();
    try {
      await t.query('BEGIN');
      await t.query(
        `INSERT INTO posting_policy_versions (id, version_no, effective_from, content_ref)
         VALUES (gen_random_uuid(), 99, now() - interval '1 second', 'uji')`,
      );
      const other = await companyFixture();
      const scopeOf = (x) => ({
        tenantId: x.tenantId,
        companyId: x.companyId,
        correlationId: randomUUID(),
      });
      await rejectsCode(
        assertPolicyApproved(t, scopeOf(other)),
        'POLICY_APPROVAL_REQUIRED',
        'versi baru belum disahkan',
      );
      await approveCompany(t, other.companyId, other.userId, 'INTERNAL', 99);
      assert.equal((await assertPolicyApproved(t, scopeOf(other))).versionNo, 99);
    } finally {
      await t.query('ROLLBACK');
      t.release();
    }
  });

  it('AT-ACC-08: periode sekali walau paralel; sebelum periode pertama; kunci tahun buku', async () => {
    const co = await companyFixture();
    // Mei tahun depan: provisioning hanya membuat periode s.d. akhir tahun berjalan, jadi
    // periode ini belum ada dan keenam pemanggil benar-benar berlomba membuatnya.
    const year =
      Number(
        new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric' }).format(
          new Date(),
        ),
      ) + 1;
    const at = new Date(`${year}-05-20T05:00:00Z`);
    const { rows: existing } = await admin.query(
      `SELECT 1 FROM accounting_periods WHERE company_id = $1 AND start_date = $2`,
      [co.companyId, `${year}-05-01`],
    );
    assert.equal(existing.length, 0);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        unit(co, (tx, scope) => resolvePeriod(tx, scope, { mode: 'CURRENT', postedAt: at })),
      ),
    );
    assert.equal(new Set(results.map((r) => r.periodId)).size, 1);
    assert.equal(results[0].startDate, `${year}-05-01`);
    assert.equal(results[0].fiscalYear, year);
    assert.equal(results[0].periodNo, 5);
    await rejectsCode(
      unit(co, (tx, scope) =>
        resolvePeriod(tx, scope, { mode: 'CURRENT', postedAt: new Date('2026-11-30T05:00:00Z') }),
      ),
      'VALIDATION_FAILED',
      'sebelum periode pertama',
      { reason: 'BEFORE_FIRST_PERIOD' },
    );
    const { rows: before } = await admin.query(
      `SELECT fiscal_year_locked_at FROM companies WHERE id = $1`,
      [co.companyId],
    );
    assert.equal(before[0].fiscal_year_locked_at, null);
    await post(co, {
      ...sources(),
      documentTotal: '1',
      anchorSide: 'DEBIT',
      lines: [
        { purpose: 'INVENTORY', side: 'DEBIT', amount: '1', warehouseId: co.warehouseId },
        { purpose: 'INVENTORY_ADJUSTMENT', side: 'CREDIT', amount: '1' },
      ],
    });
    const { rows: after2 } = await admin.query(
      `SELECT fiscal_year_locked_at FROM companies WHERE id = $1`,
      [co.companyId],
    );
    assert.ok(after2[0].fiscal_year_locked_at);
  });

  it('AT-ACC-10: reversal SYSTEM', async () => {
    const co = await companyFixture();
    const orig = await post(co, {
      ...sources(),
      documentTotal: '75',
      anchorSide: 'CREDIT',
      lines: [
        { purpose: 'INVENTORY_ADJUSTMENT', side: 'DEBIT', amount: '75' },
        { purpose: 'INVENTORY', side: 'CREDIT', amount: '75', warehouseId: co.warehouseId },
      ],
    });
    const rev = (src, purpose = 'P-12') =>
      unit(co, async (tx, scope) => {
        const p = await resolvePeriod(tx, scope, {
          mode: 'CURRENT',
          postedAt: new Date('2026-12-20T03:00:00Z'),
        });
        return reverseSystemJournal(tx, scope, {
          journalEntryId: orig.journalEntryId,
          sourceType: 'TEST_REVERSAL',
          sourceId: src,
          postingPurpose: purpose,
          documentDate: '2026-12-20',
          effectivePeriodId: p.periodId,
          description: 'Pembalik uji',
        });
      });
    await rejectsCode(rev(randomUUID(), 'P-13'), 'INTERNAL_ERROR', 'purpose beda');
    const src = randomUUID();
    const r = await rev(src);
    assert.equal(r.status, 'POSTED');
    assert.deepEqual(
      (await linesOf(r.journalEntryId)).map((l) => `${l.code}:${l.debit}:${l.credit}`),
      ['6-2100:0.0000:75.0000', '1-1400:75.0000:0.0000'],
    );
    assert.deepEqual(await rev(src), { ...r, status: 'REPLAYED' });
    await rejectsCode(rev(randomUUID()), 'REVERSAL_NOT_ALLOWED', 'reversal kedua');
    const { rows: ev } = await admin.query(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1`,
      [r.journalEntryId],
    );
    assert.deepEqual(
      ev.map((e) => e.event_type),
      ['journal.reversed'],
    );
    // Reversal atas reversal ditolak.
    await rejectsCode(
      unit(co, async (tx, scope) => {
        const p = await resolvePeriod(tx, scope, { mode: 'CURRENT' });
        return reverseSystemJournal(tx, scope, {
          journalEntryId: r.journalEntryId,
          sourceType: 'TEST_REVERSAL',
          sourceId: randomUUID(),
          postingPurpose: 'P-12',
          documentDate: '2026-12-20',
          effectivePeriodId: p.periodId,
          description: 'x',
        });
      }),
      'REVERSAL_NOT_ALLOWED',
      'reversal atas reversal',
    );
  });

  it('AT-ACC-14: tenant kedua ditolak sebelum ACCOUNTANT_REVIEWED', async () => {
    const owner = await syntheticUser();
    const mk = (slug) => ({
      idempotencyKey: randomUUID(),
      slug,
      tenantName: slug,
      planCode: PLAN_CODE,
      company: { legalName: `PT ${slug}`, displayName: slug },
      owner: { userId: owner },
      storefront: { name: slug, subdomain: slug },
      correlationId: randomUUID(),
    });
    const existing = `acc-gate-${randomUUID().slice(0, 8)}`;
    await provisionTenant(admin, mk(existing));
    await setReviewed(false);
    try {
      await rejectsCode(
        provisionTenant(admin, mk(`acc-gate-${randomUUID().slice(0, 8)}`)),
        'POLICY_REVIEW_REQUIRED',
        'tenant baru',
      );
      // Tenant yang sudah ada (slug sama, key baru) tidak terhalang.
      const again = await provisionTenant(admin, mk(existing));
      assert.equal(again.replayed, false);
    } finally {
      await setReviewed(true);
    }
  });
});
