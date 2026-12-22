/**
 * R1a S6a — procedure akuntansi (kontrak docs/contracts/r1a/07-kontrak-trpc-akuntansi.md §2.1).
 *
 *   AT-ACC-02  Mapping: usulan → approve oleh user lain menutup versi lama; pengusul tidak dapat
 *              menyetujui kecuali satu approver (SELF_APPROVED); tolak/batal; tipe/kontra salah,
 *              campur control, dan BANK ganda ditolak; kas/bank baru menunggu persetujuan.
 *   AT-ACC-03  Akun: tambah detail (kelompok 8 wajib saldo normal, kontra), ganti nama, nonaktif
 *              ditolak bila dipetakan atau bersaldo (DEF-R1A-40).
 *   AT-ACC-04  Pengesahan: syarat sistem (rekening template, usulan PENDING), INTERNAL tercatat,
 *              PRE_SIGNOFF_TEST ditolak tanpa konfigurasi, jenis sama dua kali → CONFLICT.
 *   AT-ACC-09  Permission dan isolasi company; periode dan jurnal terbaca.
 *
 * Data sintetis. Prasyarat: migration 0001…0012, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  approveMapping,
  approvePolicy,
  cancelMapping,
  createAccount,
  createCashBankAccount,
  ensureCompanyWarehouses,
  getJournal,
  getPolicyStatus,
  listAccounts,
  listCashBankAccounts,
  listJournals,
  listMappings,
  listPeriods,
  postSystemJournal,
  proposeMapping,
  rejectMapping,
  resolvePeriod,
  runInventoryUnit,
  seedRegistry,
  updateAccount,
  updateCashBankAccount,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

let admin;
let pool;
let tenantId;
const PLAN_CODE = `ACA_${randomUUID().slice(0, 8)}`;
const MANAGE = ['accounting.read@COMPANY', 'accounting.mapping.manage@COMPANY'];
const OWNER = [...MANAGE, 'postingPolicy.approve@TENANT'];

function ctxOf(co, permissions, userId) {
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
const call = (co, permissions = MANAGE, userId = co.u1) => ({
  pool,
  ctx: ctxOf(co, permissions, userId),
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

async function makeUser() {
  const id = randomUUID();
  await admin.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $2, 'ACTIVE')`,
    [id, `aca-${id.slice(0, 8)}@example.test`],
  );
  return id;
}

/** Membership tenant + company (status tertentu) untuk user. */
async function member(co, userId, status = 'ACTIVE') {
  await admin.query(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [randomUUID(), tenantId, userId],
  );
  await admin.query(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, $5, $4)
     ON CONFLICT (tenant_id, company_id, user_id) DO UPDATE SET status = EXCLUDED.status`,
    [randomUUID(), tenantId, co.companyId, userId, status],
  );
}

/** Role berisi `accounting.mapping.manage` (scope grant COMPANY), di-assign COMPANY atau TENANT. */
async function grantManage(co, userId, scopeType = 'COMPANY') {
  await member(co, userId);
  const roleId = randomUUID();
  await admin.query(
    `INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`,
    [roleId, tenantId, `ACA_${roleId.slice(0, 8)}`, userId],
  );
  await admin.query(
    `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
     VALUES ($1, $2, $3, 'accounting.mapping.manage', $4, $5)`,
    [randomUUID(), tenantId, roleId, scopeType === 'TENANT' ? 'TENANT' : 'COMPANY', userId],
  );
  await admin.query(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $4)`,
    [
      randomUUID(),
      tenantId,
      scopeType === 'TENANT' ? null : co.companyId,
      userId,
      roleId,
      scopeType,
    ],
  );
}

async function companyFixture({ managers = 2 } = {}) {
  const companyId = randomUUID();
  const u1 = await makeUser();
  const u2 = await makeUser();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
      [companyId, tenantId, `PT ACA ${companyId.slice(0, 8)}`, u1],
    );
    const wh = await ensureCompanyWarehouses(c, { tenantId, companyId, createdBy: u1 });
    await c.query(`SELECT accounting_provision_company($1, $2, $3, DATE '2026-12-01')`, [
      tenantId,
      companyId,
      u1,
    ]);
    await c.query('COMMIT');
    const co = { tenantId, companyId, u1, u2, warehouseId: wh.defaultWarehouseId };
    await grantManage(co, u1);
    if (managers > 1) await grantManage(co, u2);
    return co;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

async function accountId(co, code) {
  const { rows } = await admin.query(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [co.companyId, code],
  );
  return rows[0].id;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await seedRegistry(c);
    await c.query(
      `INSERT INTO plans (id, code, name, status, limits) VALUES (gen_random_uuid(), $1, $1, 'ACTIVE', '{}'::jsonb)`,
      [PLAN_CODE],
    );
    tenantId = randomUUID();
    await c.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status)
       SELECT $1, $2, $2, id, 'ACTIVE' FROM plans WHERE code = $3`,
      [tenantId, `aca-${tenantId.slice(0, 8)}`, PLAN_CODE],
    );
    await c.query('COMMIT');
  } finally {
    c.release();
  }
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S6a procedure akuntansi', () => {
  it('AT-ACC-02: usulan → approve user lain; versi lama tertutup; pengusul ditolak', async () => {
    const co = await companyFixture();
    const req = await proposeMapping(call(co), {
      purpose: 'INVENTORY_ADJUSTMENT',
      accountId: await accountId(co, '6-2200'),
      reason: 'Selisih opname ke beban lain',
      idempotencyKey: key(),
    });
    assert.equal(req.status, 'PENDING');
    await rejectsCode(
      proposeMapping(call(co), {
        purpose: 'INVENTORY_ADJUSTMENT',
        accountId: await accountId(co, '6-2200'),
        reason: 'dobel',
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'usulan PENDING ganda',
    );
    await rejectsCode(
      approveMapping(call(co), {
        requestId: req.id,
        expectedUpdatedAt: req.updatedAt,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'pengusul menyetujui sendiri (ada approver lain)',
    );
    const m = await approveMapping(call(co, MANAGE, co.u2), {
      requestId: req.id,
      expectedUpdatedAt: req.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(m.accountCode, '6-2200');
    assert.equal(m.version, 2);
    const all = await listMappings(call(co), { includeHistory: true });
    const adj = all.mappings.filter((x) => x.purpose === 'INVENTORY_ADJUSTMENT');
    assert.deepEqual(
      adj.map((x) => `${x.version}:${x.accountCode}:${x.validTo === null}`),
      ['2:6-2200:true', '1:6-2100:false'],
    );
    assert.equal(all.pendingRequests.length, 0);

    // Tipe/kontra salah, campur control, header.
    for (const [purpose, code, want] of [
      ['SALES_REVENUE', '6-1300', 'VALIDATION_FAILED'],
      ['SALES_RETURNS', '4-1000', 'VALIDATION_FAILED'],
      ['COGS', '5-0000', 'VALIDATION_FAILED'],
      ['GRNI', '2-1100', 'INVALID_STATE_TRANSITION'],
    ]) {
      await rejectsCode(
        proposeMapping(call(co), {
          purpose,
          accountId: await accountId(co, code),
          reason: 'x',
          idempotencyKey: key(),
        }),
        want,
        `${purpose} → ${code}`,
      );
    }

    // Tolak (user lain) dan batal (hanya pengusul).
    const r2 = await proposeMapping(call(co), {
      purpose: 'COGS',
      accountId: await accountId(co, '5-1100'),
      reason: 'uji tolak',
      idempotencyKey: key(),
    });
    await rejectsCode(
      cancelMapping(call(co, MANAGE, co.u2), {
        requestId: r2.id,
        reason: 'bukan milik saya',
        expectedUpdatedAt: r2.updatedAt,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'batal oleh bukan pengusul',
    );
    const rej = await rejectMapping(call(co, MANAGE, co.u2), {
      requestId: r2.id,
      reason: 'Tidak sesuai kebijakan',
      expectedUpdatedAt: r2.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(rej.status, 'REJECTED');
    await rejectsCode(
      approveMapping(call(co, MANAGE, co.u2), {
        requestId: r2.id,
        expectedUpdatedAt: rej.updatedAt,
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'approve usulan yang sudah ditolak',
    );
  });

  it('AT-ACC-02: satu approver → SELF_APPROVED; kas/bank baru menunggu persetujuan; BANK ganda ditolak', async () => {
    const co = await companyFixture({ managers: 1 });
    const acc = await createAccount(call(co), {
      code: '1-1202',
      name: 'Bank Operasional',
      parentId: await accountId(co, '1-0000'),
      idempotencyKey: key(),
    });
    const cb = await createCashBankAccount(call(co), {
      code: 'BANK-2',
      kind: 'BANK',
      name: 'Bank Operasional',
      bankName: 'Bank Sintetis',
      accountNumber: '000-111',
      accountId: acc.id,
      reason: 'Rekening kedua',
      idempotencyKey: key(),
    });
    assert.equal(cb.accountId, null, 'belum terpetakan sebelum disetujui');
    assert.ok(cb.pendingRequestId);
    const pending = (await listMappings(call(co))).pendingRequests[0];
    const m = await approveMapping(call(co), {
      requestId: pending.id,
      expectedUpdatedAt: pending.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(m.purpose, 'BANK');
    const { rows } = await admin.query(
      `SELECT approval_flag FROM account_mapping_change_requests WHERE id = $1`,
      [pending.id],
    );
    assert.equal(rows[0].approval_flag, 'SELF_APPROVED');
    const list = await listCashBankAccounts(call(co));
    assert.equal(list.find((x) => x.code === 'BANK-2').accountCode, '1-1202');

    await rejectsCode(
      createCashBankAccount(call(co), {
        code: 'BANK-3',
        kind: 'BANK',
        name: 'Bank Tiga',
        accountId: await accountId(co, '1-1201'),
        reason: 'akun dipakai BANK-1',
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'akun BANK dipakai kas/bank lain',
    );
    const upd = await updateCashBankAccount(call(co), {
      cashBankAccountId: list.find((x) => x.code === 'BANK-2').id,
      accountNumber: '000-222',
      expectedUpdatedAt: list.find((x) => x.code === 'BANK-2').updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(upd.accountNumber, '000-222');
  });

  it('AT-ACC-02: hitungan approver — pemegang TENANT dihitung, membership SUSPENDED tidak (review #115)', async () => {
    const co = await companyFixture({ managers: 1 });
    const r = await proposeMapping(call(co), {
      purpose: 'COGS',
      accountId: await accountId(co, '5-1100'),
      reason: 'uji approver',
      idempotencyKey: key(),
    });
    // u2 pemegang lewat assignment TENANT → u1 tidak boleh menyetujui sendiri.
    await grantManage(co, co.u2, 'TENANT');
    await rejectsCode(
      approveMapping(call(co), {
        requestId: r.id,
        expectedUpdatedAt: r.updatedAt,
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'pemegang TENANT ikut dihitung',
    );
    // Membership company u2 SUSPENDED → u1 satu-satunya approver aktif.
    await member(co, co.u2, 'SUSPENDED');
    const m = await approveMapping(call(co), {
      requestId: r.id,
      expectedUpdatedAt: r.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(m.accountCode, '5-1100');
    const { rows } = await admin.query(
      `SELECT approval_flag FROM account_mapping_change_requests WHERE id = $1`,
      [r.id],
    );
    assert.equal(rows[0].approval_flag, 'SELF_APPROVED');
  });

  it('AT-ACC-02: purpose non-R1a ditolak; validasi ulang saat approve → INVALID_STATE_TRANSITION; cancel; replay; lintas company', async () => {
    const co = await companyFixture();
    const other = await companyFixture();
    await rejectsCode(
      proposeMapping(call(co), {
        purpose: 'INVENTORY_IN_TRANSIT',
        accountId: await accountId(co, '1-1410'),
        reason: 'R1b',
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'purpose R1b',
    );
    const misc = await createAccount(call(co), {
      code: '6-3970',
      name: 'Beban uji approve',
      parentId: await accountId(co, '6-0000'),
      idempotencyKey: key(),
    });
    const idem = key();
    const r = await proposeMapping(call(co), {
      purpose: 'INVENTORY_ADJUSTMENT',
      accountId: misc.id,
      reason: 'uji',
      idempotencyKey: idem,
    });
    const replay = await proposeMapping(call(co), {
      purpose: 'INVENTORY_ADJUSTMENT',
      accountId: misc.id,
      reason: 'uji',
      idempotencyKey: idem,
    });
    assert.equal(replay.id, r.id, 'replay idempotency');
    await updateAccount(call(co), {
      accountId: misc.id,
      status: 'INACTIVE',
      expectedUpdatedAt: misc.updatedAt,
      idempotencyKey: key(),
    });
    await rejectsCode(
      approveMapping(call(co, MANAGE, co.u2), {
        requestId: r.id,
        expectedUpdatedAt: r.updatedAt,
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'akun usulan dinonaktifkan sebelum approve',
    );
    await rejectsCode(
      approveMapping(call(other, MANAGE, other.u2), {
        requestId: r.id,
        expectedUpdatedAt: r.updatedAt,
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'approve usulan company lain',
    );
    await rejectsCode(
      updateAccount(call(other), {
        accountId: misc.id,
        name: 'x',
        expectedUpdatedAt: misc.updatedAt,
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'ubah akun company lain',
    );
    const c = await cancelMapping(call(co), {
      requestId: r.id,
      reason: 'batal',
      expectedUpdatedAt: r.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(c.status, 'CANCELLED');
    const header = (await listAccounts(call(co))).find((x) => x.code === '6-0000');
    await rejectsCode(
      updateAccount(call(co), {
        accountId: header.id,
        status: 'INACTIVE',
        expectedUpdatedAt: header.updatedAt,
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'header berisi akun aktif',
    );
  });

  it('AT-ACC-03: akun — tambah detail, kelompok 8, kontra, ganti nama, nonaktif terbatas', async () => {
    const co = await companyFixture();
    const other = await createAccount(call(co), {
      code: '8-1400',
      name: 'Pendapatan Lain',
      parentId: await accountId(co, '8-0000'),
      normalBalance: 'CREDIT',
      idempotencyKey: key(),
    });
    assert.equal(other.normalBalance, 'CREDIT');
    await rejectsCode(
      createAccount(call(co), {
        code: '8-1500',
        name: 'Tanpa saldo normal',
        parentId: await accountId(co, '8-0000'),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'kelompok 8 tanpa saldo normal',
    );
    const contra = await createAccount(call(co), {
      code: '1-2290',
      name: 'Akumulasi Penyusutan Lain',
      parentId: await accountId(co, '1-0000'),
      isContra: true,
      idempotencyKey: key(),
    });
    assert.equal(contra.normalBalance, 'CREDIT');
    await rejectsCode(
      createAccount(call(co), {
        code: '6-3900',
        name: 'dobel',
        parentId: await accountId(co, '6-0000'),
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'kode ganda',
    );
    await rejectsCode(
      createAccount(call(co), {
        code: '6-3950',
        name: 'salah induk',
        parentId: await accountId(co, '1-0000'),
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'induk beda kelompok',
    );

    const inv = (await listAccounts(call(co))).find((a) => a.code === '1-1400');
    assert.equal(inv.isControl, true);
    assert.deepEqual(inv.mappedPurposes, ['INVENTORY']);
    const renamed = await updateAccount(call(co), {
      accountId: inv.id,
      name: 'Persediaan Barang Dagang',
      expectedUpdatedAt: inv.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(renamed.name, 'Persediaan Barang Dagang');
    await rejectsCode(
      updateAccount(call(co), {
        accountId: inv.id,
        status: 'INACTIVE',
        expectedUpdatedAt: renamed.updatedAt,
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'nonaktif akun dipetakan',
    );
    await rejectsCode(
      updateAccount(call(co), {
        accountId: inv.id,
        name: 'basi',
        expectedUpdatedAt: inv.updatedAt,
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'expectedUpdatedAt basi',
    );

    // DEF-R1A-40: akun bersaldo (lewat jurnal SYSTEM) tidak dapat dinonaktifkan.
    await admin.query(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
         approved_by, signer_title, build_ref, checklist_ref, created_by)
       SELECT gen_random_uuid(), $1, $2, id, 'INTERNAL', $3, 'Direktur', 'test', 'C.1', $3
         FROM posting_policy_versions WHERE version_no = 1`,
      [co.tenantId, co.companyId, co.u1],
    );
    const misc = await createAccount(call(co), {
      code: '6-3960',
      name: 'Beban uji',
      parentId: await accountId(co, '6-0000'),
      idempotencyKey: key(),
    });
    await proposeMapping(call(co), {
      purpose: 'INVENTORY_ADJUSTMENT',
      accountId: misc.id,
      reason: 'uji saldo',
      idempotencyKey: key(),
    }).then((r) =>
      approveMapping(call(co, MANAGE, co.u2), {
        requestId: r.id,
        expectedUpdatedAt: r.updatedAt,
        idempotencyKey: key(),
      }),
    );
    await runInventoryUnit(pool, ctxOf(co, [], co.u1), async (tx) => {
      const scope = {
        tenantId: co.tenantId,
        companyId: co.companyId,
        userId: co.u1,
        correlationId: randomUUID(),
      };
      const p = await resolvePeriod(tx, scope, {
        mode: 'CURRENT',
        postedAt: new Date('2026-12-10T03:00:00Z'),
      });
      return postSystemJournal(tx, scope, {
        sourceType: 'TEST_DOC',
        sourceId: randomUUID(),
        postingPurpose: 'P-12',
        documentDate: '2026-12-10',
        effectivePeriodId: p.periodId,
        description: 'Saldo uji',
        documentTotal: '10',
        anchorSide: 'DEBIT',
        lines: [
          { purpose: 'INVENTORY_ADJUSTMENT', side: 'DEBIT', amount: '10' },
          { purpose: 'INVENTORY', side: 'CREDIT', amount: '10', warehouseId: co.warehouseId },
        ],
      });
    });
    // Pindahkan mapping dari akun bersaldo, lalu coba nonaktifkan.
    const back = await proposeMapping(call(co), {
      purpose: 'INVENTORY_ADJUSTMENT',
      accountId: await accountId(co, '6-2100'),
      reason: 'kembali',
      idempotencyKey: key(),
    });
    await approveMapping(call(co, MANAGE, co.u2), {
      requestId: back.id,
      expectedUpdatedAt: back.updatedAt,
      idempotencyKey: key(),
    });
    const fresh = (await listAccounts(call(co))).find((a) => a.code === '6-3960');
    await rejectsCode(
      updateAccount(call(co), {
        accountId: fresh.id,
        status: 'INACTIVE',
        expectedUpdatedAt: fresh.updatedAt,
        idempotencyKey: key(),
      }),
      'INVALID_STATE_TRANSITION',
      'nonaktif akun bersaldo',
    );

    // Jurnal dan periode terbaca.
    const page = await listJournals(call(co), { limit: 10 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].totalDebit, '10.0000');
    const j = await getJournal(call(co), { journalEntryId: page.items[0].id });
    assert.deepEqual(
      j.lines.map((l) => `${l.accountCode}:${l.debit}:${l.credit}`),
      ['6-3960:10.0000:0.0000', '1-1400:0.0000:10.0000'],
    );
    const periods = await listPeriods(call(co), { fiscalYear: 2026 });
    assert.equal(periods[0].startDate, '2026-12-01');
  });

  it('journal.list: paginasi tidak melompati jurnal satu transaksi (review #115 B2)', async () => {
    const co = await companyFixture();
    await admin.query(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id, approval_kind,
         approved_by, signer_title, build_ref, checklist_ref, created_by)
       SELECT gen_random_uuid(), $1, $2, id, 'INTERNAL', $3, 'Direktur', 'test', 'C.1', $3
         FROM posting_policy_versions WHERE version_no = 1`,
      [co.tenantId, co.companyId, co.u1],
    );
    await runInventoryUnit(pool, ctxOf(co, [], co.u1), async (tx) => {
      const scope = {
        tenantId: co.tenantId,
        companyId: co.companyId,
        userId: co.u1,
        correlationId: randomUUID(),
      };
      const p = await resolvePeriod(tx, scope, {
        mode: 'CURRENT',
        postedAt: new Date('2026-12-10T03:00:00Z'),
      });
      for (let i = 0; i < 5; i++) {
        await postSystemJournal(tx, scope, {
          sourceType: 'TEST_DOC',
          sourceId: randomUUID(),
          postingPurpose: 'P-12',
          documentDate: '2026-12-10',
          effectivePeriodId: p.periodId,
          description: `Jurnal ${i}`,
          documentTotal: '1',
          anchorSide: 'DEBIT',
          lines: [
            { purpose: 'INVENTORY_ADJUSTMENT', side: 'DEBIT', amount: '1' },
            { purpose: 'INVENTORY', side: 'CREDIT', amount: '1', warehouseId: co.warehouseId },
          ],
        });
      }
    });
    const seen = [];
    let cursor;
    do {
      const page = await listJournals(call(co), { limit: 2, cursor });
      seen.push(...page.items.map((x) => x.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5);
    await rejectsCode(
      getJournal(call(await companyFixture()), { journalEntryId: seen[0] }),
      'NOT_FOUND',
      'jurnal company lain',
    );
  });

  it('AT-ACC-04: pengesahan — syarat sistem, INTERNAL, PRE_SIGNOFF_TEST, dobel', async () => {
    const co = await companyFixture();
    const s0 = await getPolicyStatus(call(co));
    assert.equal(s0.approved, false);
    assert.deepEqual(s0.acceptedApprovalKinds, ['INTERNAL']);
    assert.ok(s0.missingRequirements.some((m) => m.code === 'BANK_ACCOUNT_NOT_RENAMED'));
    const approveInput = {
      policyVersionId: s0.activeVersion.id,
      approvalKind: 'INTERNAL',
      signerTitle: 'Direktur Utama',
      checklistRef: 'C.1 ditandatangani 2026-12-22',
      idempotencyKey: key(),
    };
    await rejectsCode(
      approvePolicy(call(co, MANAGE), approveInput),
      'FORBIDDEN',
      'tanpa postingPolicy.approve',
    );
    await rejectsCode(
      approvePolicy(call(co, OWNER), approveInput),
      'INVALID_STATE_TRANSITION',
      'syarat belum terpenuhi',
    );
    await rejectsCode(
      approvePolicy(call(co, OWNER), {
        ...approveInput,
        approvalKind: 'PRE_SIGNOFF_TEST',
        idempotencyKey: key(),
      }),
      'VALIDATION_FAILED',
      'PRE_SIGNOFF_TEST tanpa konfigurasi',
    );
    const bank = (await listAccounts(call(co))).find((a) => a.code === '1-1201');
    await updateAccount(call(co), {
      accountId: bank.id,
      name: 'Bank Sintetis 000-999',
      expectedUpdatedAt: bank.updatedAt,
      idempotencyKey: key(),
    });
    const ok = await approvePolicy(call(co, OWNER), { ...approveInput, idempotencyKey: key() });
    assert.equal(ok.approvalKind, 'INTERNAL');
    assert.match(ok.buildRef, /\+/);
    const s1 = await getPolicyStatus(call(co));
    assert.equal(s1.approved, true);
    assert.deepEqual(s1.missingRequirements, []);
    await rejectsCode(
      approvePolicy(call(co, OWNER), { ...approveInput, idempotencyKey: key() }),
      'CONFLICT',
      'jenis sama dua kali',
    );
  });

  it('AT-ACC-09: permission dan isolasi company', async () => {
    const a = await companyFixture();
    const b = await companyFixture();
    await rejectsCode(listAccounts(call(a, [])), 'FORBIDDEN', 'tanpa accounting.read');
    await rejectsCode(
      proposeMapping(call(a, ['accounting.read@COMPANY']), {
        purpose: 'COGS',
        accountId: await accountId(a, '5-1100'),
        reason: 'x',
        idempotencyKey: key(),
      }),
      'FORBIDDEN',
      'tanpa accounting.mapping.manage',
    );
    await rejectsCode(
      proposeMapping(call(a), {
        purpose: 'COGS',
        accountId: await accountId(b, '5-1100'),
        reason: 'x',
        idempotencyKey: key(),
      }),
      'NOT_FOUND',
      'akun company lain',
    );
    const accA = await listAccounts(call(a));
    assert.ok(accA.every((x) => x.id !== undefined));
    const idsB = new Set((await listAccounts(call(b))).map((x) => x.id));
    assert.ok(accA.every((x) => !idsB.has(x.id)));
  });
});
