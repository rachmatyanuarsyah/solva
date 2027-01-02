/**
 * R1a S10c PR 1 — audit log tenant (kontrak docs/contracts/r1a/16-kontrak-audit-ekspor.md §2–§3;
 * FR-008, DEC-R1A-108..122).
 *
 *   AT-AUD-01 [K]  Setiap aksi §2.2 tercatat; audit gagal membatalkan perubahannya; SELF_APPROVED
 *                  hanya untuk pengecualian satu penyetuju; provisioning ulang tidak menulis lagi.
 *   AT-AUD-02 [K]  Nilai penanda tidak masuk snapshot; setiap kunci snapshot ada di registry.
 *   AT-AUD-03 [K]  Jangkauan tenant dan company; tenant lain tidak terlihat.
 *   AT-AUD-04 [K]  Rincian menurut izin di company baris itu; nilai persediaan, juga di CSV.
 *   AT-AUD-05      Filter, kursor, rentang, pelaku, CSV, ip_hash.
 *
 * Data sintetis. Prasyarat: migration 0001…0030, role app_rw. Dijalankan paling akhir di CI, karena
 * AT-AUD-02 juga memeriksa audit yang ditulis semua suite lain di database yang sama.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  AUDIT_ACTIONS,
  AUDIT_FIELDS,
  CHANGED_LABELS,
  STRICT_POLICY_GATE,
  activatePriceList,
  approveAdjustment,
  approveManualJournal,
  approveMapping,
  approvePolicy,
  approveStockCount,
  archivePriceList,
  auditClientHash,
  cancelAdjustment,
  cancelManualJournal,
  cancelMapping,
  cancelStockCount,
  codeLabel,
  configurePolicyGate,
  createAccount,
  createAdjustment,
  createCashBankAccount,
  createManualJournal,
  createPriceList,
  createShippingMethod,
  createSqlContextRepository,
  createStockCount,
  createWarehouse,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  exportAccounting,
  exportAudit,
  getPolicyStatus,
  hashToken,
  listAccounts,
  listAudit,
  listAuditActors,
  loadActorGrants,
  postStockCount,
  proposeMapping,
  provisionTenant,
  recordStockCounts,
  rejectAdjustment,
  rejectManualJournal,
  rejectMapping,
  resolveContext,
  reverseManualJournal,
  seedRegistry,
  setDefaultWarehouse,
  setPriceListItems,
  startStockCount,
  submitAdjustment,
  submitManualJournal,
  submitStockCount,
  updateAccount,
  updateCashBankAccount,
  updateShippingMethod,
  updateWarehouse,
  verifyProvisionedTenant,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
/** Tanggal WIB relatif hari ini; rentangnya longgar supaya uji tahan melewati tengah malam. */
const wib = (days) =>
  new Date(Date.now() + 7 * 3600_000 + days * 86_400_000).toISOString().slice(0, 10);
const RANGE = { from: wib(-1), to: wib(1) };
/** Penanda data pribadi dan teks bebas: tidak boleh ada di snapshot mana pun. */
const MARK = 'PENANDA-RAHASIA';
const REASON = `alasan ${MARK}`;
const PLAN = `AUD-${randomUUID().slice(0, 8)}`;

let admin;
let pool;
let T;
const key = () => randomUUID();
const q = (sql, params) => admin.query(sql, params);

async function rejectsCode(promise, code, message) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `${message}: dapat ${err.code} (${err.message})`);
    return true;
  });
}

async function makeUser(name) {
  const id = key();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `aud-${id.slice(0, 8)}@contoh.test`, name],
  );
  return id;
}

async function join(t, userId, companyIds, status = 'ACTIVE') {
  await q(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [key(), t.tenantId, userId, status],
  );
  for (const c of companyIds) {
    await q(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $4)`,
      [key(), t.tenantId, c, userId, status],
    );
  }
}

/** Assign role bawaan: `companyId` null = seluruh tenant. */
const assign = (t, userId, role, companyId = null) =>
  q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     SELECT $1, $2, $3, $4, id, $5, $4 FROM roles WHERE tenant_id = $2 AND key = $6`,
    [key(), t.tenantId, companyId, userId, companyId === null ? 'TENANT' : 'COMPANY', role],
  );

/** Panggilan dengan izin nyata dari role, seperti `resolveContext`. */
async function as(t, userId, companyId = t.a, client) {
  const c = await pool.connect();
  let grants;
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [t.tenantId]);
    ({ grants } = await loadActorGrants(c, t.tenantId, userId, { companyId }));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  return {
    pool,
    ctx: {
      correlationId: key(),
      audience: 'STAFF',
      userId,
      tenantId: t.tenantId,
      companyId,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(grants.map((g) => `${g.permissionKey}@${g.scope}`)),
      platformRoles: new Set(),
      mfaSatisfied: true,
      ...(client === undefined ? {} : { client }),
    },
  };
}

const provisionInput = (slug, owner) => ({
  idempotencyKey: key(),
  slug,
  tenantName: `Tenant ${MARK}`,
  planCode: PLAN,
  company: { legalName: `PT ${MARK}`, displayName: 'Toko A' },
  owner: { userId: owner },
  storefront: { name: 'Toko', subdomain: slug },
  correlationId: key(),
});

async function tenant() {
  const owner = await makeUser('Olivia Owner');
  const input = provisionInput(`aud-${key().slice(0, 8)}`, owner);
  const p = await provisionTenant(admin, input);
  const b = key();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT B', 'Toko B', 'ACTIVE', $3)`,
    [b, p.tenantId, owner],
  );
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    const scope = { tenantId: p.tenantId, companyId: b, createdBy: owner };
    await ensureCompanyWarehouses(c, scope);
    await ensureCompanyAccounting(c, scope);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  return { tenantId: p.tenantId, a: p.companyId, b, owner, storefrontId: p.storefrontId, input };
}

/** Hapus baris uji; trigger append-only dimatikan hanya di transaksi ini (superuser). */
async function dropAudit(where, params) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(`DELETE FROM audit_logs WHERE ${where}`, params);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

const rowsFor = async (id) =>
  (
    await q(
      `SELECT action, before_snapshot AS before, after_snapshot AS after, flags, actor_id, company_id,
              actor_type, ip_hash, user_agent_hash
         FROM audit_logs WHERE resource_id = $1 ORDER BY created_at, id`,
      [id],
    )
  ).rows;
const actionsFor = async (id) => (await rowsFor(id)).map((r) => r.action);
const version = async (table, id) =>
  (await q(`SELECT updated_at FROM ${table} WHERE id = $1`, [id])).rows[0].updated_at.toISOString();

async function sku(t, companyId) {
  const [uom, product, id] = [key(), key(), key()];
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, $4, 'Pcs', $5)`,
    [uom, t.tenantId, companyId, `P${uom.slice(0, 6).toUpperCase()}`, t.owner],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Bubuk', $4, 'ACTIVE', $5)`,
    [product, t.tenantId, companyId, `p-${product}`, t.owner],
  );
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, status,
                       track_inventory, created_by)
     VALUES ($1, $2, $3, $4, $5, 'Bubuk', $6, 'ACTIVE', true, $7)`,
    [id, t.tenantId, companyId, product, `SKU-${id.slice(0, 8)}`, uom, t.owner],
  );
  return id;
}

const warehouseOf = async (companyId) =>
  (
    await q(
      `SELECT w.id, l.id AS location FROM warehouses w
         JOIN warehouse_locations l ON l.warehouse_id = w.id AND l.is_default
        WHERE w.company_id = $1 AND w.is_default`,
      [companyId],
    )
  ).rows[0];

const accountId = async (companyId, code) =>
  (await q(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [companyId, code]))
    .rows[0].id;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TEXT_SHAPES = {
  slug: /^[a-z0-9]+(-[a-z0-9]+)*$/,
  number: /^(ADJ|CNT|JU)-\d{4}-\d{6}$/,
  orderNumber: /^SO-\d{4}-\d{6}$/,
  invoiceNumber: /^INV-\d{4}-\d{6}$/,
  code: /^[A-Z0-9][A-Z0-9_-]{0,31}$/,
  accountCode: /^\d-\d{4}$/,
  accountNumberLast4: /^\d{1,4}$/,
  transferredOn: DAY,
  paidOn: DAY,
  deliveredOn: DAY,
  cutOverDate: DAY,
  from: DAY,
  to: DAY,
  planCode: /^[A-Z0-9][A-Za-z0-9_-]{0,31}$/,
  domain: /^([a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$/,
};

/** Bentuk nilai yang diizinkan per kunci registry. */
function validValue(k, v) {
  const kind = AUDIT_FIELDS[k]?.kind;
  const list = Array.isArray(v) ? v : [v];
  const str = (re) => typeof v === 'string' && re.test(v);
  if (k === 'courierCode') return str(/^[A-Z][A-Z_]{1,19}$/);
  switch (kind) {
    case 'internal':
      return (
        k === 'parameterKey' ||
        (k === 'lastCostLedgerId' ? str(/^\d+$/) : list.every((x) => UUID.test(x)))
      );
    case 'warehouse':
    case 'sku':
      return list.every((x) => UUID.test(x));
    case 'bool':
      return typeof v === 'boolean';
    case 'number':
      return typeof v === 'number' || str(/^-?\d+\.\d{6}$/);
    case 'money':
      return str(/^-?\d+\.\d{4}$/);
    case 'cost':
      return str(/^-?\d+\.(\d{4}|\d{8})$/);
    case 'instant':
      return str(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
    case 'count':
      return Array.isArray(v) && v.every((x) => !/[\s@]/.test(JSON.stringify(x)));
    case 'dataset':
      return Array.isArray(v) && v.every((x) => codeLabel(kind, x) !== undefined);
    case 'fields':
      return Array.isArray(v) && v.every((x) => Object.hasOwn(CHANGED_LABELS, x));
    case 'totals':
      return Object.entries(v).every(([n, x]) =>
        n === 'lines' ? typeof x === 'number' : /^\d+\.\d{4}$/.test(x),
      );
    case 'text':
      return TEXT_SHAPES[k] !== undefined && str(TEXT_SHAPES[k]);
    default:
      return typeof v === 'string' && codeLabel(kind, v) !== undefined;
  }
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 8 });
  configurePolicyGate(STRICT_POLICY_GATE);
  await seedRegistry(admin);
  // Gerbang tenant kedua (DEF-R1A-30): data uji, bukan review akuntan sungguhan.
  await q(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'Audit')`, [key(), PLAN]);
  T = await tenant();
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S10c audit: penulisan', () => {
  it('AT-AUD-01: provisioning satu baris tingkat tenant, juga saat diulang', async () => {
    await provisionTenant(admin, T.input);
    await provisionTenant(admin, { ...T.input, idempotencyKey: key() });
    const rows = await rowsFor(T.tenantId);
    assert.equal(rows.length, 1);
    assert.deepEqual(
      [rows[0].action, rows[0].actor_type, rows[0].actor_id, rows[0].company_id, rows[0].after],
      ['tenant.provisioned', 'PLATFORM_OPERATOR', null, null, { planCode: PLAN }],
    );
    // Tenant dari sebelum rilis ini belum punya baris itu; mengulang tidak mengarang riwayat.
    const old = await tenant();
    await dropAudit(`tenant_id = $1`, [old.tenantId]);
    await provisionTenant(admin, { ...old.input, idempotencyKey: key() });
    assert.deepEqual(await rowsFor(old.tenantId), []);
  });

  it('DEC-R1A-123: Owner mendapat assignment TENANT sekali, juga untuk tenant lama', async () => {
    const old = await tenant();
    const held = async () =>
      (
        await q(
          `SELECT scope_type, company_id FROM role_assignments
            WHERE tenant_id = $1 AND user_id = $2 ORDER BY scope_type`,
          [old.tenantId, old.owner],
        )
      ).rows;
    const whole = { scope_type: 'TENANT', company_id: null };
    assert.deepEqual(await held(), [whole]);
    // Tenant dari sebelum keputusan ini hanya punya assignment COMPANY.
    await q(
      `UPDATE role_assignments SET scope_type = 'COMPANY', company_id = $2 WHERE tenant_id = $1`,
      [old.tenantId, old.a],
    );
    const verify = async () => {
      const c = await admin.connect();
      try {
        return await verifyProvisionedTenant(c, old.tenantId);
      } finally {
        c.release();
      }
    };
    // Kunci lama hanya diputar ulang; verifikasi harus melaporkan yang belum ada.
    await provisionTenant(admin, old.input);
    assert.ok((await verify()).includes('owner_tenant_assignment'));
    for (let i = 0; i < 2; i += 1)
      await provisionTenant(admin, { ...old.input, idempotencyKey: key() });
    assert.ok(!(await verify()).includes('owner_tenant_assignment'));
    assert.deepEqual(await held(), [{ scope_type: 'COMPANY', company_id: old.a }, whole]);
    // Assignment TENANT bukan keanggotaan: konteks company B ditolak sampai ia menjadi anggota.
    const open = async (companyId) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        return await resolveContext(c, createSqlContextRepository(), {
          builder: 'company',
          correlationId: key(),
          sessionToken: token,
          requestedCompanyId: companyId,
        });
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    };
    const token = randomBytes(32).toString('hex');
    await q(
      `INSERT INTO sessions (id, user_id, audience, tenant_id, company_id, token_hash,
                             csrf_secret_hash, mfa_satisfied, expires_at)
       VALUES ($1, $2, 'STAFF', $3, $4, $5, 'x', true, now() + interval '1 hour')`,
      [key(), old.owner, old.tenantId, old.a, hashToken(token)],
    );
    assert.equal((await open(old.a)).companyId, old.a);
    await rejectsCode(open(old.b), 'FORBIDDEN', 'company tanpa keanggotaan');
    await join(old, old.owner, [old.b]);
    assert.ok((await open(old.b)).permissions.has('order.read@TENANT'));
  });

  it('AT-AUD-01: akun, kas/bank, mapping, dan kebijakan', async () => {
    const o = await as(T, T.owner);
    const id = await accountId(T.a, '1-1201');
    await updateAccount(o, {
      accountId: id,
      name: `Bank ${MARK}`,
      expectedUpdatedAt: await version('accounts', id),
      idempotencyKey: key(),
    });
    assert.deepEqual((await rowsFor(id))[0].after, {
      code: '1-1201',
      accountType: 'ASSET',
      status: 'ACTIVE',
      changed: ['name'],
    });
    // Nilai yang sama dikirim ulang → tanpa audit.
    await updateAccount(o, {
      accountId: id,
      name: `Bank ${MARK}`,
      status: 'ACTIVE',
      expectedUpdatedAt: await version('accounts', id),
      idempotencyKey: key(),
    });
    assert.equal((await rowsFor(id)).length, 1);
    const parent = (await listAccounts(o)).find((x) => x.code === '1-0000');
    const acc = await createAccount(o, {
      code: '1-1209',
      name: `Bank ${MARK}`,
      parentId: parent.id,
      idempotencyKey: key(),
    });
    assert.deepEqual(await actionsFor(acc.id), ['accounting.account.created']);

    const cb = await createCashBankAccount(o, {
      code: 'BANK2',
      kind: 'BANK',
      name: `Bank ${MARK}`,
      bankName: `Bank ${MARK}`,
      accountNumber: '77-8899-0011',
      accountId: acc.id,
      reason: REASON,
      idempotencyKey: key(),
    });
    const upd = await updateCashBankAccount(o, {
      cashBankAccountId: cb.id,
      accountHolder: `Pemilik ${MARK}`,
      accountNumber: '7788992222',
      expectedUpdatedAt: cb.updatedAt,
      idempotencyKey: key(),
    });
    assert.equal(upd.accountNumber, '7788992222');
    const cbRows = await rowsFor(cb.id);
    assert.deepEqual(
      cbRows.map((r) => r.action),
      ['accounting.cash_bank.created', 'accounting.cash_bank.updated'],
    );
    assert.equal(cbRows[1].before.accountNumberLast4, '0011');
    assert.equal(cbRows[1].after.accountNumberLast4, '2222');
    assert.deepEqual(cbRows[1].after.changed, ['accountNumber', 'accountHolder']);

    // Usulan BANK dari kas/bank baru; satu approver → SELF_APPROVED.
    const reqId = cb.pendingRequestId;
    await approveMapping(o, {
      requestId: reqId,
      expectedUpdatedAt: await version('account_mapping_change_requests', reqId),
      idempotencyKey: key(),
    });
    const m = await rowsFor(reqId);
    assert.deepEqual(
      m.map((r) => [r.action, r.flags]),
      [
        ['accounting.mapping.proposed', []],
        ['accounting.mapping.approved', ['SELF_APPROVED']],
      ],
    );
    assert.deepEqual(m[1].before, { accountCode: null });
    assert.equal(m[1].after.accountCode, '1-1209');

    for (const [decide, action] of [
      [rejectMapping, 'accounting.mapping.rejected'],
      [cancelMapping, 'accounting.mapping.cancelled'],
    ]) {
      const target = await createAccount(o, {
        code: decide === rejectMapping ? '5-1108' : '5-1109',
        name: 'HPP lain',
        parentId: (await listAccounts(o)).find((x) => x.code === '5-0000').id,
        idempotencyKey: key(),
      });
      const r = await proposeMapping(o, {
        purpose: 'COGS',
        accountId: target.id,
        reason: REASON,
        idempotencyKey: key(),
      });
      await decide(o, {
        requestId: r.id,
        expectedUpdatedAt: r.updatedAt,
        reason: REASON,
        idempotencyKey: key(),
      });
      const rows = await rowsFor(r.id);
      assert.equal(rows[1].action, action);
      assert.deepEqual(rows[1].flags, [], 'menolak usulan sendiri tidak ditandai');
      assert.ok(rows[1].before.accountCode?.startsWith('5-'), 'akun lama');
      assert.equal(rows[1].after.accountCode, target.code);
    }

    const status = await getPolicyStatus(o);
    await approvePolicy(o, {
      policyVersionId: status.activeVersion.id,
      approvalKind: 'INTERNAL',
      signerTitle: `Direktur ${MARK}`,
      checklistRef: `ref ${MARK}`,
      idempotencyKey: key(),
    });
    const pol = await q(
      `SELECT after_snapshot AS after FROM audit_logs
        WHERE tenant_id = $1 AND action = 'accounting.policy.approved'`,
      [T.tenantId],
    );
    assert.equal(pol.rowCount, 1);
    assert.equal(pol.rows[0].after.approvalKind, 'INTERNAL');
  });

  it('AT-AUD-01: adjustment dan opname; audit gagal membatalkan perubahannya', async () => {
    const o = await as(T, T.owner);
    const s = await sku(T, T.a);
    const w = await warehouseOf(T.a);
    const draft = () =>
      createAdjustment(o, {
        warehouseId: w.id,
        reason: 'FOUND',
        note: REASON,
        lines: [{ skuId: s, quantityDelta: '5', fallbackUnitCost: '1234', note: REASON }],
        idempotencyKey: key(),
      });
    const step = (fn, a, extra = {}) =>
      fn(o, {
        adjustmentId: a.id,
        expectedUpdatedAt: a.updatedAt,
        idempotencyKey: key(),
        ...extra,
      });
    await step(cancelAdjustment, await draft(), { reason: REASON });
    const rejected = await step(submitAdjustment, await draft());
    await step(rejectAdjustment, rejected, { reason: REASON });
    assert.deepEqual(
      (await rowsFor(rejected.id)).map((r) => [r.action, r.flags]),
      [
        ['inventory.adjustment.submitted', []],
        ['inventory.adjustment.rejected', []],
      ],
    );
    const pending = await step(submitAdjustment, await draft());

    // Audit ditolak database → posting dan statusnya ikut batal.
    await q(`CREATE OR REPLACE FUNCTION aud_test_block() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN
               IF NEW.resource_id = TG_ARGV[0]::uuid THEN RAISE EXCEPTION 'audit ditolak'; END IF;
               RETURN NEW;
             END $$`);
    await q(`CREATE TRIGGER aud_test_block BEFORE INSERT ON audit_logs FOR EACH ROW
             EXECUTE FUNCTION aud_test_block('${pending.id}')`);
    try {
      await assert.rejects(step(approveAdjustment, pending));
    } finally {
      await q(`DROP TRIGGER aud_test_block ON audit_logs`);
      await q(`DROP FUNCTION aud_test_block()`);
    }
    const kept = await q(
      `SELECT status, (SELECT count(*)::int FROM inventory_movements WHERE sku_id = $2) AS moves
         FROM inventory_adjustments WHERE id = $1`,
      [pending.id, s],
    );
    assert.deepEqual(kept.rows[0], { status: 'PENDING_APPROVAL', moves: 0 });

    await step(approveAdjustment, pending);
    const ok = (await rowsFor(pending.id)).at(-1);
    assert.equal(ok.action, 'inventory.adjustment.approved');
    assert.deepEqual(ok.flags, ['SELF_APPROVED']);
    assert.deepEqual(
      [ok.after.status, ok.after.lineCount, ok.after.warehouseId, typeof ok.after.postingId],
      ['POSTED', 1, w.id, 'string'],
    );

    const cstep = (fn, c, extra = {}) =>
      fn(o, {
        stockCountId: c.id,
        expectedUpdatedAt: c.updatedAt,
        idempotencyKey: key(),
        ...extra,
      });
    const count = () =>
      createStockCount(o, { warehouseId: w.id, skuIds: [s], note: REASON, idempotencyKey: key() });
    const dropped = await count();
    await cstep(cancelStockCount, dropped, { reason: REASON });
    let c = await cstep(startStockCount, await count());
    c = await cstep(recordStockCounts, c, {
      counts: [{ skuId: s, locationId: w.location, countedQty: '4' }],
    });
    c = await cstep(submitStockCount, c);
    c = await cstep(approveStockCount, c);
    c = await cstep(postStockCount, c);
    assert.deepEqual(
      (await rowsFor(c.id)).map((r) => [r.action, r.flags, r.after.varianceLineCount]),
      [
        ['inventory.stock_count.submitted', [], 1],
        ['inventory.stock_count.approved', ['SELF_APPROVED'], 1],
        ['inventory.stock_count.posted', [], 1],
      ],
    );
    assert.deepEqual(await actionsFor(dropped.id), ['inventory.stock_count.cancelled']);
  });

  it('AT-AUD-01: jurnal manual, pembalikan, dan ekspor akuntansi', async () => {
    const o = await as(T, T.owner);
    const [x, y] = [await accountId(T.a, '6-1100'), await accountId(T.a, '6-1200')];
    const draft = () =>
      createManualJournal(o, {
        description: REASON,
        lines: [
          { accountId: x, debit: '1000', credit: '0', description: REASON },
          { accountId: y, debit: '0', credit: '1000' },
        ],
        idempotencyKey: key(),
      });
    const step = (fn, j, extra = {}) =>
      fn(o, {
        journalEntryId: j.id,
        expectedUpdatedAt: j.updatedAt,
        idempotencyKey: key(),
        ...extra,
      });
    const cancelled = await draft();
    await step(cancelManualJournal, cancelled, { reason: REASON });
    assert.deepEqual(await actionsFor(cancelled.id), ['journal.manual.cancelled']);
    const r = await step(submitManualJournal, await draft());
    await step(rejectManualJournal, r, { reason: REASON });
    const j = await step(approveManualJournal, await step(submitManualJournal, await draft()));
    const rev = await reverseManualJournal(o, {
      journalEntryId: j.id,
      description: REASON,
      idempotencyKey: key(),
    });
    await step(approveManualJournal, rev);
    assert.deepEqual(
      (await rowsFor(r.id)).map((e) => [e.action, e.flags]),
      [
        ['journal.manual.submitted', []],
        ['journal.manual.rejected', []],
      ],
    );
    const jr = await rowsFor(j.id);
    assert.deepEqual(
      jr.map((e) => [e.action, e.flags, e.after.total]),
      [
        ['journal.manual.submitted', [], '1000.0000'],
        ['journal.manual.approved', ['SELF_APPROVED'], '1000.0000'],
      ],
    );
    assert.equal(jr[1].after.number, j.journalNumber);
    const rr = await rowsFor(rev.id);
    assert.deepEqual(
      rr.map((e) => [e.action, e.after.reversalOfEntryId]),
      [
        ['journal.manual.reversal_submitted', j.id],
        ['journal.manual.reversed', j.id],
      ],
    );
    await exportAccounting(o, { kind: 'JOURNAL', ...RANGE });
    const ex = await q(
      `SELECT after_snapshot AS after FROM audit_logs
        WHERE tenant_id = $1 AND action = 'accounting.exported'`,
      [T.tenantId],
    );
    assert.equal(ex.rowCount, 1);
    assert.equal(ex.rows[0].after.kind, 'JOURNAL');
    assert.ok(ex.rows[0].after.rowCount >= 4);
  });

  it('AT-AUD-01: price list, gudang, dan metode kirim', async () => {
    const o = await as(T, T.owner);
    const s = await sku(T, T.a);
    const list = async () => {
      const l = await createPriceList(o, { name: `Daftar ${MARK}`, idempotencyKey: key() });
      await setPriceListItems(o, {
        priceListId: l.id,
        items: [{ skuId: s, price: '5000', effectiveFrom: new Date().toISOString() }],
        idempotencyKey: key(),
      });
      await activatePriceList(o, { priceListId: l.id, idempotencyKey: key() });
      return l;
    };
    const first = await list();
    const second = await list();
    await archivePriceList(o, { priceListId: second.id, idempotencyKey: key() });
    const fr = await rowsFor(first.id);
    assert.deepEqual(
      fr.map((r) => r.action),
      [
        'pricing.price_list.items_changed',
        'pricing.price_list.activated',
        'pricing.price_list.archived',
      ],
    );
    assert.deepEqual(fr[0].after, { status: 'DRAFT', upserted: 1, closed: 0, resumed: 0 });
    assert.equal(fr[2].after.replacedBy, second.id);
    assert.equal((await actionsFor(second.id)).at(-1), 'pricing.price_list.archived');

    const old = await warehouseOf(T.a);
    const w = await createWarehouse(o, {
      code: 'W2',
      name: `Gudang ${MARK}`,
      address: { line1: `Jl. ${MARK}` },
      idempotencyKey: key(),
    });
    const u = await updateWarehouse(o, {
      warehouseId: w.id,
      address: { line1: `Jl. baru ${MARK}` },
      expectedUpdatedAt: w.updatedAt,
      idempotencyKey: key(),
    });
    // Tanpa perubahan → tanpa audit.
    await updateWarehouse(o, {
      warehouseId: w.id,
      isSellable: true,
      expectedUpdatedAt: u.updatedAt,
      idempotencyKey: key(),
    });
    await setDefaultWarehouse(o, { warehouseId: w.id, idempotencyKey: key() });
    await setDefaultWarehouse(o, { warehouseId: w.id, idempotencyKey: key() });
    const wr = await rowsFor(w.id);
    assert.deepEqual(
      wr.map((r) => r.action),
      [
        'inventory.warehouse.created',
        'inventory.warehouse.updated',
        'inventory.warehouse.default_changed',
      ],
    );
    assert.deepEqual(wr[1].after.changed, ['address']);
    assert.deepEqual(wr[2].before, { defaultWarehouseId: old.id });

    const m = await createShippingMethod(o, {
      storefrontId: T.storefrontId,
      code: 'KURIR',
      name: `Kurir ${MARK}`,
      methodType: 'FLAT_RATE',
      flatFee: '15000',
      idempotencyKey: key(),
    });
    await updateShippingMethod(o, {
      shippingMethodId: m.id,
      flatFee: '17000',
      expectedUpdatedAt: m.updatedAt,
      idempotencyKey: key(),
    });
    const mr = await rowsFor(m.id);
    assert.deepEqual(
      [mr[0].action, mr[1].action, mr[1].after.changed],
      ['shipping.method.created', 'shipping.method.updated', ['flatFee']],
    );
    assert.deepEqual([mr[1].before.flatFee, mr[1].after.flatFee], ['15000.0000', '17000.0000']);
  });

  it('AT-AUD-01: persetujuan oleh orang lain tidak bertanda', async () => {
    const t = await tenant();
    const fina = await makeUser('Fina Finance');
    await join(t, fina, [t.a]);
    await assign(t, fina, 'FINANCE', t.a);
    const o = await as(t, t.owner);
    const cogs = await createAccount(o, {
      code: '5-1109',
      name: 'HPP lain',
      parentId: (await listAccounts(o)).find((x) => x.code === '5-0000').id,
      idempotencyKey: key(),
    });
    const req = await proposeMapping(o, {
      purpose: 'COGS',
      accountId: cogs.id,
      reason: REASON,
      idempotencyKey: key(),
    });
    await approveMapping(await as(t, fina), {
      requestId: req.id,
      expectedUpdatedAt: req.updatedAt,
      idempotencyKey: key(),
    });
    const rows = await rowsFor(req.id);
    assert.deepEqual([rows.at(-1).action, rows.at(-1).flags], ['accounting.mapping.approved', []]);
  });

  it('AT-AUD-02: penanda tidak masuk snapshot; semua kunci dan aksi di database terdaftar', async () => {
    const own = await q(
      `SELECT DISTINCT action FROM audit_logs
        WHERE before_snapshot::text LIKE $1 OR after_snapshot::text LIKE $1`,
      [`%${MARK}%`],
    );
    assert.deepEqual(own.rows, []);
    const keys = await q(
      `SELECT DISTINCT action, k FROM audit_logs a
         CROSS JOIN LATERAL (
           SELECT jsonb_object_keys(a.before_snapshot) AS k WHERE jsonb_typeof(a.before_snapshot) = 'object'
           UNION SELECT jsonb_object_keys(a.after_snapshot) WHERE jsonb_typeof(a.after_snapshot) = 'object'
         ) x`,
    );
    const missing = keys.rows.filter((r) => !AUDIT_ACTIONS[r.action]?.keys.includes(r.k));
    assert.deepEqual(missing, [], 'kunci atau aksi di luar registry');
    // Bentuk nilai per kunci: nama, telepon, atau nomor rekening di kunci yang sah pun tertangkap.
    const values = await q(
      `SELECT DISTINCT action, e.key, e.value FROM audit_logs a
         CROSS JOIN LATERAL (
           SELECT * FROM jsonb_each(a.before_snapshot) WHERE jsonb_typeof(a.before_snapshot) = 'object'
           UNION ALL
           SELECT * FROM jsonb_each(a.after_snapshot) WHERE jsonb_typeof(a.after_snapshot) = 'object'
         ) e WHERE e.value <> 'null'`,
    );
    const odd = values.rows.filter(
      (r) =>
        !(r.action === 'inventory.projection.rebuilt' && r.key === 'reason') &&
        !validValue(r.key, r.value),
    );
    assert.deepEqual(odd, [], 'nilai tidak sesuai bentuk kuncinya, atau kode tanpa label awam');
    for (const spec of Object.values(AUDIT_ACTIONS))
      for (const k of spec.keys) assert.ok(Object.hasOwn(AUDIT_FIELDS, k), k);
  });
});

describe('S10c audit: pembacaan', () => {
  let t;
  const u = {};
  const planted = [];
  const list = async (user, input = {}, companyId = t.a) =>
    listAudit(await as(t, user, companyId), { ...RANGE, limit: 100, ...input });

  /** Baris audit langsung, untuk aksi yang sulit dipicu di sini. */
  async function row(companyId, action, extra = {}) {
    const id = key();
    planted.push(id);
    await q(
      `INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, actor_id, action,
          resource_type, resource_id, before_snapshot, after_snapshot, flags, correlation_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, coalesce($13, now()))`,
      [
        id,
        extra.tenantId ?? t.tenantId,
        companyId,
        extra.actorType ?? 'USER',
        extra.actor ?? t.owner,
        action,
        extra.type ?? 'order',
        extra.resource ?? key(),
        extra.before ?? null,
        extra.after ?? null,
        extra.flags ?? [],
        key(),
        extra.at ?? null,
      ],
    );
    return id;
  }

  // Baris buatan dihapus supaya AT-AUD-02 tetap berlaku bila suite diulang di database yang sama.
  after(() => dropAudit(`id = ANY($1::uuid[])`, [planted]));

  before(async () => {
    t = await tenant();
    for (const [k, name, role, companies, at] of [
      ['admin', 'Tia Admin', 'TENANT_ADMIN', [t.a], null],
      ['auditor', 'Audi Auditor', 'READ_ONLY_AUDITOR', [t.a], null],
      ['auditorA', 'Ana Auditor', 'READ_ONLY_AUDITOR', [t.a], 'a'],
      ['finance', 'Fina Finance', 'FINANCE', [t.a], 'a'],
      ['inventory', 'Ivan Stok', 'INVENTORY_MANAGER', [t.a], 'a'],
    ]) {
      u[k] = await makeUser(name);
      await join(t, u[k], companies);
      await assign(t, u[k], role, at === null ? null : t[at]);
    }
  });

  it('AT-AUD-03: jangkauan tenant, company, dan tenant lain', async () => {
    const a = await row(t.a, 'order.cancelled', { after: { status: 'CANCELLED' } });
    const b = await row(t.b, 'order.cancelled', { after: { status: 'CANCELLED' } });
    const other = await row(T.a, 'order.cancelled', { tenantId: T.tenantId });
    for (const who of ['admin', 'auditor']) {
      const r = await list(u[who]);
      const ids = r.items.map((i) => i.id);
      assert.equal(r.tenantWide, true, who);
      assert.ok(ids.includes(a) && ids.includes(b), who);
      assert.ok(!ids.includes(other), who);
      assert.ok(
        r.items.some((i) => i.action === 'tenant.provisioned' && i.companyId === null),
        `${who}: baris tingkat tenant`,
      );
      assert.deepEqual(r.companies.map((c) => c.name).sort(), ['Toko A', 'Toko B']);
      const onlyB = await list(u[who], { companyId: t.b });
      assert.deepEqual(
        onlyB.items.map((i) => i.id),
        [b],
      );
      await rejectsCode(list(u[who], { companyId: T.a }), 'FORBIDDEN', 'company tenant lain');
    }
    for (const who of ['finance', 'auditorA']) {
      const r = await list(u[who]);
      assert.equal(r.tenantWide, false, who);
      assert.ok(
        r.items.every((i) => i.companyId === t.a),
        who,
      );
      assert.ok(
        r.items.some((i) => i.id === a),
        who,
      );
      assert.equal(r.companies.length, 1);
      await rejectsCode(list(u[who], { companyId: t.b }), 'FORBIDDEN', `${who} ke company lain`);
      assert.equal((await list(u[who], { companyId: t.a })).items.length, r.items.length);
    }
    // Owner hasil provisioning (DEC-R1A-123); assignment COMPANY saja tetap hanya company itu.
    const own = await list(t.owner);
    assert.ok(own.tenantWide && own.items.some((i) => i.id === b));
    const co = await makeUser('Oki Owner');
    await join(t, co, [t.a]);
    await assign(t, co, 'OWNER', t.a);
    const narrow = await list(co);
    assert.deepEqual(
      [narrow.tenantWide, narrow.items.every((i) => i.companyId === t.a)],
      [false, true],
    );
    await rejectsCode(list(u.inventory), 'FORBIDDEN', 'tanpa audit.read');
    await rejectsCode(list(u.inventory, { from: 'x' }), 'FORBIDDEN', 'izin sebelum validasi');

    // Assignment gudang dengan grant TENANT tidak memberi akses (scope yang lebih sempit).
    const w = await makeUser('Wawan Gudang');
    await join(t, w, [t.a]);
    await q(
      `INSERT INTO role_assignments (id, tenant_id, company_id, warehouse_id, user_id, role_id,
                                     scope_type, created_by)
       SELECT $1, $2, $3, $4, $5, id, 'WAREHOUSE', $5 FROM roles
        WHERE tenant_id = $2 AND key = 'READ_ONLY_AUDITOR'`,
      [key(), t.tenantId, t.a, (await warehouseOf(t.a)).id, w],
    );
    const call = await as(t, w);
    call.ctx.permissions = new Set(['audit.read@TENANT']);
    await rejectsCode(listAudit(call, RANGE), 'FORBIDDEN', 'assignment gudang');
  });

  it('AT-AUD-04: rincian menurut izin di company baris itu, nilai persediaan, dan CSV', async () => {
    const w = await warehouseOf(t.a);
    const s = await sku(t, t.a);
    const snapshot = {
      skuId: s,
      warehouseId: w.id,
      quantityOnHand: '10.000000',
      averageCost: '4321.00000000',
      inventoryValue: '43210.0000',
      lastCostLedgerId: '99',
      kolomAsing: 'BOCOR',
    };
    const rebuilt = await row(t.a, 'inventory.projection.rebuilt', {
      type: 'inventory_balance',
      before: snapshot,
      after: { ...snapshot, quantityOnHand: '11.000000', reason: 'salah hitung' },
    });
    const refund = await row(t.a, 'refund.approved', {
      type: 'refund',
      after: { status: 'APPROVED', amount: '777000.0000' },
    });
    const refundB = await row(t.b, 'refund.approved', {
      type: 'refund',
      after: { status: 'APPROVED', amount: '888000.0000' },
    });
    const find = (r, id) => r.items.find((i) => i.id === id);

    const fin = await list(u.finance);
    const f = find(fin, rebuilt);
    assert.equal(f.detailVisible, true);
    assert.equal(f.costHidden, false);
    const byKey = Object.fromEntries(f.fields.map((x) => [x.key, [x.before, x.after]]));
    assert.deepEqual(byKey.quantityOnHand, ['10', '11']);
    assert.deepEqual(byKey.averageCost, ['Rp4.321', 'Rp4.321']);
    assert.deepEqual(byKey.reason, [null, 'salah hitung']);
    assert.match(byKey.skuId[0], /^SKU-.* Bubuk$/);
    assert.equal(byKey.warehouseId[0], 'MAIN');
    assert.ok(!('lastCostLedgerId' in byKey) && !JSON.stringify(fin).includes('BOCOR'));
    assert.deepEqual(
      find(fin, refund).fields.map((x) => [x.label, x.after]),
      [
        ['Status', 'Disetujui'],
        ['Nominal', 'Rp777.000'],
      ],
    );

    // Tenant Administrator: stok terlihat, nilainya tidak; refund company B tanpa keanggotaan.
    const adm = await list(u.admin);
    const ar = find(adm, rebuilt);
    assert.deepEqual([ar.detailVisible, ar.costHidden], [true, true]);
    assert.ok(!JSON.stringify(adm).includes('4.321') && !JSON.stringify(adm).includes('43.210'));
    const hidden = find(adm, refundB);
    assert.deepEqual([hidden.detailVisible, hidden.fields], [false, []]);
    assert.ok(!/888\.000|888000/.test(JSON.stringify(adm)));

    // Izin rincian hanya di company lain → tersembunyi, walau anggota keduanya.
    const mix = await makeUser('Mira Campur');
    await join(t, mix, [t.a, t.b]);
    await assign(t, mix, 'READ_ONLY_AUDITOR', t.a);
    await q(`DELETE FROM role_assignments WHERE user_id = $1`, [mix]);
    const role = key();
    await q(
      `INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`,
      [role, t.tenantId, `AUD_${role.slice(0, 8)}`, mix],
    );
    await q(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1, $2, $3, 'audit.read', 'TENANT', $4)`,
      [key(), t.tenantId, role, mix],
    );
    await q(
      `INSERT INTO role_assignments (id, tenant_id, user_id, role_id, scope_type, created_by)
       VALUES ($1, $2, $3, $4, 'TENANT', $3)`,
      [key(), t.tenantId, mix, role],
    );
    await assign(t, mix, 'FINANCE', t.b);
    const m = await list(mix);
    assert.equal(find(m, refund).detailVisible, false);
    assert.equal(find(m, refundB).detailVisible, true);

    // CSV: penyamaran yang sama, dan dicatat.
    const csv = await exportAudit(await as(t, u.admin), RANGE);
    assert.ok(csv.content.startsWith('\uFEFFwaktu_utc,company,'));
    assert.ok(!/4\.321|43\.210|888\.000|BOCOR/.test(csv.content));
    assert.match(csv.content, /Rincian disembunyikan/);
    assert.match(csv.content, /Nilai persediaan disembunyikan/);
    const logged = await q(
      `SELECT after_snapshot AS after, company_id FROM audit_logs
        WHERE tenant_id = $1 AND action = 'audit.exported'`,
      [t.tenantId],
    );
    assert.equal(logged.rowCount, 1);
    assert.deepEqual(
      [logged.rows[0].after.rowCount, logged.rows[0].after.allCompanies, logged.rows[0].company_id],
      [csv.rowCount, true, t.a],
    );
    // Auditor tidak memegang export.create; hak ekspor satu company tidak membuka seluruh tenant.
    await rejectsCode(exportAudit(await as(t, u.auditor), RANGE), 'FORBIDDEN', 'auditor');
    await rejectsCode(exportAudit(await as(t, mix), RANGE), 'FORBIDDEN', 'ekspor seluruh tenant');
    const partial = await exportAudit(await as(t, mix), { ...RANGE, companyId: t.b });
    assert.ok(partial.content.includes('888.000') && !partial.content.includes('Toko A'));
  });

  it('AT-AUD-05: filter, kursor pada waktu yang sama, rentang, pelaku, formula, dan ip_hash', async () => {
    const at = new Date(Date.now() - 40 * 86_400_000);
    const day = new Date(at.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
    const R = { from: day, to: day };
    const order = key();
    const ids = [];
    for (let i = 0; i < 5; i += 1)
      ids.push(await row(t.a, 'order.cancelled', { at, resource: order }));
    const flagged = await row(t.a, 'refund.approved', {
      at,
      flags: ['SELF_APPROVED'],
      type: 'refund',
    });
    const byFina = await row(t.b, 'refund.failed', { at, actor: u.finance, type: 'refund' });

    const seen = [];
    let cursor;
    do {
      const p = await list(u.admin, { ...R, limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...p.items.map((i) => i.id));
      cursor = p.nextCursor;
    } while (cursor !== null);
    assert.deepEqual([...seen].sort(), [...ids, flagged, byFina].sort());
    assert.equal(new Set(seen).size, 7);

    const only = async (f) => (await list(u.admin, { ...R, ...f })).items.map((i) => i.id);
    assert.deepEqual(await only({ flag: 'SELF_APPROVED' }), [flagged]);
    assert.deepEqual(await only({ actorId: u.finance }), [byFina]);
    assert.deepEqual((await only({ category: 'REFUND' })).sort(), [flagged, byFina].sort());
    assert.deepEqual(await only({ action: 'refund.failed' }), [byFina]);
    assert.deepEqual(await only({ action: 'refund.failed', category: 'ORDER' }), []);
    // Waktu di rincian memakai zona company, bukan UTC.
    const due = await row(t.a, 'order.manual.placed', {
      at,
      after: { status: 'PLACED', paymentDeadlineAt: '2026-12-28T17:30:00.000Z' },
    });
    const placed = (await list(u.admin, { ...R, action: 'order.manual.placed' })).items;
    assert.equal(placed[0].id, due);
    const { fields } = placed[0];
    assert.equal(
      fields.find((f) => f.key === 'paymentDeadlineAt').after.replace(/\s/g, ' '),
      '29 Des 2026, 00.30',
    );
    const next = new Date(Date.parse(day) + 86_400_000).toISOString().slice(0, 10);
    assert.deepEqual(await only({ from: next, to: next }), []);
    const bounds = async (from, to) => list(u.admin, { from, to });
    await rejectsCode(bounds('2026-01-01', '2027-01-02'), 'VALIDATION_FAILED', '367 hari');
    await bounds('2026-01-01', '2027-01-01');
    await rejectsCode(bounds('2026-02-30', '2026-03-01'), 'VALIDATION_FAILED', 'tanggal salah');
    await rejectsCode(bounds('2026-01-02', '2026-01-01'), 'VALIDATION_FAILED', 'terbalik');
    await rejectsCode(list(u.admin, { flag: 'X' }), 'VALIDATION_FAILED', 'tanda asing');

    // Pelaku yang aksesnya dicabut tetap dapat dipilih; undangan tidak.
    const gone = await makeUser('=Gita Keluar');
    await join(t, gone, [t.a], 'REMOVED');
    const invited = await makeUser('Indra Undangan');
    await join(t, invited, [t.a], 'INVITED');
    const onlyB = await makeUser('Bimo B');
    await join(t, onlyB, [t.b]);
    const names = async (who) => (await listAuditActors(await as(t, who))).items.map((i) => i.name);
    const all = await names(u.admin);
    assert.ok(all.includes('=Gita Keluar') && all.includes('Bimo B'));
    assert.ok(!all.includes('Indra Undangan'));
    const fin = await names(u.finance);
    assert.ok(fin.includes('=Gita Keluar') && !fin.includes('Bimo B'));

    await row(t.a, 'order.cancelled', { at, actor: gone });
    const csv = await exportAudit(await as(t, u.admin), { ...R, actorId: gone });
    assert.match(csv.content, /,'=Gita Keluar,/);

    const secrets = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
    const client = {
      ipHash: auditClientHash(secrets, 'IP', '203.0.113.7'),
      userAgentHash: auditClientHash(secrets, 'USER_AGENT', 'Uji/1.0'),
    };
    assert.notEqual(client.ipHash, auditClientHash(secrets, 'USER_AGENT', '203.0.113.7'));
    const l = await createPriceList(await as(t, t.owner), { name: 'IP', idempotencyKey: key() });
    await archivePriceList(await as(t, t.owner, t.a, client), {
      priceListId: l.id,
      idempotencyKey: key(),
    });
    const [r] = await rowsFor(l.id);
    assert.deepEqual([r.ip_hash, r.user_agent_hash], [client.ipHash, client.userAgentHash]);
    assert.ok(!JSON.stringify(await list(u.admin)).includes(client.ipHash));
    const [none] = await rowsFor(t.tenantId);
    assert.deepEqual([none.ip_hash, none.user_agent_hash], [null, null]);
  });
});
