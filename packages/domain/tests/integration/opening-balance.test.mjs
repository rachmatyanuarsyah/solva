/**
 * R1a S10a — saldo awal: dokumen, impor CSV, dua orang, posting P-16 (kontrak
 * docs/contracts/r1a/14-kontrak-saldo-awal.md §3, §5; FR-121–FR-124, US-016, DEC-R1A-77..95).
 *
 *   AT-OPB-02 [K]  US-016: jurnal di tanggal cut-over, Ekuitas Saldo Awal kredit Rp360 juta.
 *   AT-OPB-03      Transaksi operasional menolak; jurnal manual tidak.
 *   AT-OPB-04 [K]  Bersamaan dengan adjustment dan penerimaan, termasuk saat periode berjalan belum
 *                  ada, dan verifikasi pembayaran. Pembalikan bersamaan dengan handover dan
 *                  pembayaran supplier.
 *   AT-OPB-05      CSV: angka, tanggal, pemisah, judul, nomor baris, semua atau tidak.
 *   AT-OPB-06      Dua orang dan SELF_APPROVED.
 *   AT-OPB-07 [K]  Pesanan lama: harga ketikan, kunci draft, handover bertahap, batal sebagian,
 *                  refund, tagihan kurir, dan .voidOrder.
 *   AT-OPB-08 [K]  Σ subledger = GL (stok, utang, GRNI, deposit, titipan), juga setelah pembalikan
 *                  dan dokumen pengganti.
 *   AT-OPB-09      Pembalikan: semua saldo 0 di cut-over dan hari ini, penolakan, salinan, void bill.
 *   AT-OPB-10 [K]  Dokumen pada batas baris < 10 detik; gagal di tengah tanpa sisa.
 *   AT-OPB-11      Periode pertama mengikuti cut-over sampai tahun buku terkunci.
 *   AT-OPB-12      .notice hanya boolean, untuk pemegang izin di scope apa pun.
 *
 * Data sintetis. Prasyarat: migration 0001…0028, role app_rw.
 */
/* global process, performance, console, setTimeout, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  allocateFulfillment,
  approveManualJournal,
  approveOpeningBalance,
  approveRefund,
  bookShipment,
  cancelOpeningBalance,
  cancelOrder,
  cancelOrderLines,
  configurePolicyGate,
  copyReversedOpeningBalance,
  createManualJournal,
  createManualOrder,
  createOpeningBalance,
  createOpeningOrder,
  createSupplier,
  discardManualOrderDraft,
  ensureCompanyWarehouses,
  exportOpeningLines,
  getFulfillment,
  getManualOrderContext,
  getOpeningBalance,
  getOrder,
  getPayment,
  getRefund,
  handOverFulfillment,
  importOpeningLines,
  listOpeningBalances,
  listOpeningLines,
  openGrniReport,
  openPassThroughReport,
  openPayablesReport,
  openingBalanceNotice,
  openingTemplate,
  placeManualOrder,
  postInventory,
  postOpeningBalance,
  postSupplierBill,
  previewOpeningBalance,
  readOpeningCsv,
  recordReceipt,
  recordSupplierPayment,
  reopenOpeningBalance,
  reverseOpeningBalance,
  runInventoryUnit,
  saveSupplierBillDraft,
  seedRegistry,
  setOpeningCutOverDate,
  setOpeningLines,
  setRefundDestination,
  splitFulfillmentFlow,
  submitManualJournal,
  trialBalance,
  updateManualOrderDraft,
  updateSupplier,
  uploadStaffProof,
  validateOpeningBalance,
  voidOpeningOrder,
  voidSupplierBill,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
let admin;
let pool;
let tenantId;

const IMPORT = 'accounting.openingBalance.import';
const APPROVE = 'accounting.openingBalance.approve';
const FINANCE = [
  IMPORT,
  APPROVE,
  'accounting.openingBalance.post',
  'accounting.read',
  'accounting.journal.createManual',
  'accounting.journal.approve',
  'purchasing.read',
  'purchasing.bill.manage',
  'purchasing.po.manage',
  'purchasing.payment.record',
  'accounting.export.create',
  'order.createManual',
  'order.read',
  'order.cancel',
  'payment.read',
  'payment.proof.review',
  'payment.recordReceipt',
  'refund.read',
  'refund.approve',
  'refund.markPaid',
  'fulfillment.read',
  'fulfillment.allocate',
  'fulfillment.pack',
  'fulfillment.handOver',
  'shipment.book',
  'customer.read',
];

const q = (sql, params) => admin.query(sql, params);
const key = () => randomUUID();
const day = (d) => d.toISOString().slice(0, 10);
const jakarta = new Date(Date.now() + 7 * 3600_000);
const TODAY = day(jakarta);
/** Hari terakhir bulan lalu dan bulan sebelumnya (WIB). */
const CUT = day(new Date(Date.UTC(jakarta.getUTCFullYear(), jakarta.getUTCMonth(), 0)));
const EARLIER = day(new Date(Date.UTC(jakarta.getUTCFullYear(), jakarta.getUTCMonth() - 1, 0)));
const monthOf = (d) => `${d.slice(0, 7)}-01`;

async function rejectsCode(promise, code, message, reason) {
  let caught;
  await assert.rejects(promise, (err) => {
    caught = err;
    assert.equal(err.code, code, `${message}: dapat ${err.code} (${err.message})`);
    if (reason !== undefined) assert.equal(err.details?.reason, reason, message);
    return true;
  });
  return caught;
}

async function makeUser(name = 'Fina') {
  const id = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `opb-${id.slice(0, 8)}@contoh.test`, name],
  );
  return id;
}

async function grant(co, userId, keys = FINANCE) {
  await q(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $3) ON CONFLICT (tenant_id, user_id) DO NOTHING`,
    [key(), tenantId, userId],
  );
  await q(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
    [key(), tenantId, co.companyId, userId],
  );
  const role = randomUUID();
  await q(`INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`, [
    role,
    tenantId,
    `OPB_${role.slice(0, 8)}`,
    userId,
  ]);
  await q(
    `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
     SELECT gen_random_uuid(), $1, $2, k, 'COMPANY', $3 FROM unnest($4::text[]) k`,
    [tenantId, role, userId, keys],
  );
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     VALUES ($1, $2, $3, $4, $5, 'COMPANY', $4)`,
    [key(), tenantId, co.companyId, userId, role],
  );
}

const call = (co, userId = co.u1, keys = FINANCE) => ({
  pool,
  ctx: {
    correlationId: randomUUID(),
    audience: 'STAFF',
    userId,
    tenantId,
    companyId: co.companyId,
    storefrontId: null,
    customerAccountId: null,
    permissions: new Set(keys.map((k) => `${k}@COMPANY`)),
    platformRoles: new Set(),
    mfaSatisfied: true,
  },
});

/** Company baru berakuntansi mulai bulan berjalan, dua orang Finance, gudang, dan supplier. */
async function company({ holders = 2, approve = true } = {}) {
  const co = { companyId: randomUUID(), u1: await makeUser('Fina'), u2: await makeUser('Budi') };
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1, $2, $4, $4, 'ACTIVE', $3)`,
      [co.companyId, tenantId, co.u1, `PT OPB ${co.companyId.slice(0, 8)}`],
    );
    ({ defaultWarehouseId: co.wh } = await ensureCompanyWarehouses(c, {
      tenantId,
      companyId: co.companyId,
      createdBy: co.u1,
    }));
    await c.query(`SELECT accounting_provision_company($1, $2, $3)`, [
      tenantId,
      co.companyId,
      co.u1,
    ]);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  if (approve)
    await q(
      `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
          approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
       SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
         FROM posting_policy_versions v ORDER BY v.version_no DESC LIMIT 1`,
      [key(), tenantId, co.companyId, co.u1],
    );
  await grant(co, co.u1);
  if (holders > 1) await grant(co, co.u2);
  co.uom = randomUUID();
  co.product = randomUUID();
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [co.uom, tenantId, co.companyId, co.u1],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi', 'kopi', 'ACTIVE', $4)`,
    [co.product, tenantId, co.companyId, co.u1],
  );
  await sku(co, ['KOPI-A', 'KOPI-B', 'Kopi-a']);
  co.whCode = (await q(`SELECT code FROM warehouses WHERE id = $1`, [co.wh])).rows[0].code;
  for (const [supplierType, name] of [
    ['GOODS', 'PT Bahan Baku'],
    ['COURIER', 'JNE'],
  ])
    await createSupplier(call(co), {
      supplierType,
      name,
      paymentTermDays: 14,
      idempotencyKey: key(),
    });
  return co;
}

async function sku(co, codes, track = true) {
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, created_by)
     SELECT gen_random_uuid(), $1, $2, $3, c, c, $4, 1000, $5, $6 FROM unnest($7::text[]) c`,
    [tenantId, co.companyId, co.product, co.uom, track, co.u1, codes],
  );
}

const act = (d, extra = {}) => ({
  openingBalanceId: d.openingBalanceId,
  expectedUpdatedAt: d.updatedAt,
  idempotencyKey: key(),
  ...extra,
});
const create = (co, cutOverDate = CUT, user = co.u1) =>
  createOpeningBalance(call(co, user), { cutOverDate, idempotencyKey: key() });
const load = (co, d, lineType, content, user = co.u1) =>
  importOpeningLines(call(co, user), act(d, { lineType, content }));

const stockCsv = (co, rows) =>
  [
    'kode_gudang,kode_lokasi,kode_sku,qty,harga_per_satuan',
    ...rows.map((r) => `${co.whCode},,${r}`),
  ].join('\n');

/** Dokumen US-016 siap diposting. */
async function ready(co, { cut = CUT, stock = true, grni = false } = {}) {
  let d = await create(co, cut);
  if (stock)
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,3000,100000', 'KOPI-B,2000,50000']));
  d = await load(
    co,
    d,
    'AP_OPEN',
    `tipe_supplier;nama_supplier;nomor_tagihan;tanggal_tagihan;jatuh_tempo;sisa\ngoods;pt bahan baku;INV-7;${cut};31/12/2099;120000000`,
  );
  d = await load(co, d, 'CASH_BANK', 'kode_kas_bank,saldo\nbank-1,80000000');
  if (grni)
    d = await load(
      co,
      d,
      'GRNI_OPEN',
      'nama_supplier\treferensi_penerimaan\tnilai\nPT Bahan Baku\tSJ-1\t2500000',
    );
  d = await validateOpeningBalance(call(co), act(d));
  return approveOpeningBalance(call(co, co.u2), act(d));
}
const post = (co, d, user = co.u1) => postOpeningBalance(call(co, user), act(d));

async function gl(co, before = '9999-12-31') {
  const { rows } = await q(
    `SELECT l.posting_purpose_line AS p, sum(l.debit - l.credit)::float8 AS s
       FROM journal_lines l JOIN journal_entries e ON e.id = l.journal_entry_id
      WHERE l.company_id = $1 AND e.accounting_date <= $2::date
      GROUP BY 1 HAVING sum(l.debit - l.credit) <> 0`,
    [co.companyId, before],
  );
  return Object.fromEntries(rows.map((r) => [r.p, r.s]));
}

const count = async (co, table) =>
  (await q(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`, [co.companyId])).rows[0]
    .n;

/** Adjustment atau penerimaan langsung ke mesin posting (transaksi operasional). */
function adjustment(co, client, type = 'ADJUSTMENT') {
  const scope = {
    tenantId,
    companyId: co.companyId,
    userId: co.u1,
    correlationId: randomUUID(),
  };
  const run = async (tx) =>
    postInventory(tx, scope, {
      postingType: type,
      sourceType: 'TEST',
      sourceId: randomUUID(),
      idempotencyKey: key(),
      documentDate: TODAY,
      occurredAt: new Date().toISOString(),
      lines: [
        {
          warehouseId: co.wh,
          skuId: (
            await tx.query(`SELECT id FROM skus WHERE sku_code = 'KOPI-B' AND company_id = $1`, [
              co.companyId,
            ])
          ).rows[0].id,
          movementType: `${type}_IN`,
          quantity: '1',
          ...(type === 'RECEIPT' ? { inValue: '10' } : { fallbackUnitCost: '10' }),
        },
      ],
    });
  return client === undefined ? runInventoryUnit(pool, scope, run) : run(client);
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 10 });
  configurePolicyGate(STRICT_POLICY_GATE);
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  const plan = randomUUID();
  tenantId = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'OPB')`, [
    plan,
    `OPB-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenantId, `opb-${tenantId.slice(0, 8)}`, plan],
  );
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S10a saldo awal', () => {
  it('AT-OPB-02 [K], AT-OPB-11: US-016 diposting di tanggal cut-over', async () => {
    const co = await company();
    const d = await ready(co);
    const pv = await previewOpeningBalance(call(co), { openingBalanceId: d.openingBalanceId });
    assert.equal(pv.debit, '480000000.0000');
    assert.equal(pv.credit, '120000000.0000');
    assert.equal(pv.equity, '360000000.0000');
    assert.deepEqual([pv.errorCount, pv.warnings, pv.blocker], [0, [], null]);

    const r = await post(co, d);
    assert.equal(r.status, 'POSTED');
    const want = {
      INVENTORY: 400_000_000,
      BANK: 80_000_000,
      ACCOUNTS_PAYABLE: -120_000_000,
      OPENING_BALANCE_EQUITY: -360_000_000,
    };
    assert.deepEqual(await gl(co, CUT), want, 'saldo pada tanggal cut-over');
    const { rows } = await q(
      `SELECT e.posting_purpose, to_char(e.accounting_date, 'YYYY-MM-DD') AS d,
              to_char(p.start_date, 'YYYY-MM-DD') AS p
         FROM journal_entries e JOIN accounting_periods p ON p.id = e.effective_period_id
        WHERE e.company_id = $1`,
      [co.companyId],
    );
    assert.deepEqual(
      rows,
      [1, 2].map(() => ({ posting_purpose: 'P-16', d: CUT, p: monthOf(CUT) })),
    );
    const { rows: c } = await q(
      `SELECT to_char(first_period_start, 'YYYY-MM-DD') AS f, to_char(cut_over_date, 'YYYY-MM-DD') AS c
         FROM companies WHERE id = $1`,
      [co.companyId],
    );
    assert.deepEqual(c, [{ f: monthOf(CUT), c: CUT }]);

    const { rows: pools } = await q(
      `SELECT s.sku_code, b.quantity_on_hand::float8 AS qty, c.inventory_value::float8 AS v,
              c.average_cost::float8 AS avg
         FROM inventory_balances b JOIN skus s ON s.id = b.sku_id
         JOIN inventory_cost_balances c ON c.warehouse_id = b.warehouse_id AND c.sku_id = b.sku_id
        WHERE b.company_id = $1 ORDER BY 1`,
      [co.companyId],
    );
    assert.deepEqual(pools, [
      { sku_code: 'KOPI-A', qty: 3000, v: 300_000_000, avg: 100_000 },
      { sku_code: 'KOPI-B', qty: 2000, v: 100_000_000, avg: 50_000 },
    ]);
    const tb = await trialBalance(call(co), { asOf: CUT });
    assert.ok(JSON.stringify(tb).includes('360000000'), 'neraca saldo memuat saldo awal');

    const { rows: ev } = await q(
      `SELECT payload->'payload' AS p FROM outbox_events WHERE company_id = $1 AND event_type = 'opening_balance.posted'`,
      [co.companyId],
    );
    assert.equal(ev.length, 1);
    const list = await listOpeningBalances(call(co));
    assert.equal(list.blocker, 'ALREADY_POSTED');
    assert.deepEqual([list.firstPeriodStart, list.locked], [monthOf(CUT), true], 'kalender layar');
    assert.equal(list.items[0].approvedByName, 'Budi');
    await rejectsCode(create(co), 'OPENING_BALANCE_NOT_ALLOWED', 'dokumen kedua', 'ALREADY_POSTED');
    const again = { ...act(d), idempotencyKey: key() };
    await rejectsCode(postOpeningBalance(call(co), again), 'CONFLICT', 'posting ulang versi lama');
  });

  it('AT-OPB-08 [K]: Σ laporan utang dan GRNI = GL; tagihan saldo awal dapat dibayar', async () => {
    const co = await company();
    await post(co, await ready(co, { grni: true }));
    const g = await gl(co);
    const ap = await openPayablesReport(call(co));
    const grni = await openGrniReport(call(co));
    assert.equal(Number(ap.total), -g.ACCOUNTS_PAYABLE);
    assert.equal(Number(grni.total), -g.GRNI);
    assert.deepEqual(
      [
        ap.items[0].opening,
        ap.items[0].billNumber,
        grni.items[0].opening,
        grni.items[0].receiptNumber,
      ],
      [true, 'INV-7', true, 'SJ-1'],
    );
    const { rows } = await q(`SELECT id, updated_at FROM supplier_bills WHERE company_id = $1`, [
      co.companyId,
    ]);
    const { rows: bank } = await q(
      `SELECT id FROM cash_bank_accounts WHERE company_id = $1 AND kind = 'BANK'`,
      [co.companyId],
    );
    await recordSupplierPayment(call(co), {
      supplierBillId: rows[0].id,
      expectedUpdatedAt: rows[0].updated_at.toISOString(),
      cashBankAccountId: bank[0].id,
      paidOn: TODAY,
      amount: '20000000',
      reference: 'TRF-1',
      idempotencyKey: key(),
    });
    assert.equal(
      Number((await openPayablesReport(call(co))).total),
      -(await gl(co)).ACCOUNTS_PAYABLE,
    );
  });

  it('saldo kredit, akun lain, dan dokumen tanpa stok', async () => {
    const co = await company();
    let d = await create(co);
    d = await setOpeningLines(
      call(co),
      act(d, { lineType: 'CASH_BANK', rows: [{ kode_kas_bank: 'BANK-1', saldo: '-1500000' }] }),
    );
    const { rows: acc } = await q(
      `SELECT code, account_type FROM accounts a WHERE company_id = $1 AND NOT is_header
          AND account_type IN ('ASSET', 'EQUITY', 'REVENUE') ORDER BY code`,
      [co.companyId],
    );
    const mapped = new Set(
      (
        await q(
          `SELECT a.code FROM account_mappings m JOIN accounts a ON a.id = m.account_id WHERE m.company_id = $1`,
          [co.companyId],
        )
      ).rows.map((r) => r.code),
    );
    const asset = acc.find((a) => a.account_type === 'ASSET' && !mapped.has(a.code)).code;
    const revenue = acc.find((a) => a.account_type === 'REVENUE').code;
    const control = (
      await q(
        `SELECT a.code FROM account_mappings m JOIN accounts a ON a.id = m.account_id
          WHERE m.company_id = $1 AND m.purpose = 'GRNI'`,
        [co.companyId],
      )
    ).rows[0].code;
    const bad = await rejectsCode(
      setOpeningLines(
        call(co),
        act(d, {
          lineType: 'OTHER',
          rows: [control, revenue, '3-2000', '1-1100'].map((kode_akun) => ({
            kode_akun,
            debit: '1',
          })),
        }),
      ),
      'VALIDATION_FAILED',
      'akun terlarang',
      'IMPORT_ERRORS',
    );
    assert.deepEqual(
      bad.details.rowErrors.map((e) => [e.row, e.column]),
      [1, 2, 3, 4].map((n) => [n, 'kode_akun']),
    );
    await rejectsCode(
      setOpeningLines(
        call(co),
        act(d, { lineType: 'OTHER', rows: [{ kode_akun: asset, debit: '0', kredit: '5' }] }),
      ),
      'VALIDATION_FAILED',
      'kedua sisi terisi',
    );
    d = await setOpeningLines(
      call(co),
      act(d, { lineType: 'OTHER', rows: [{ kode_akun: asset, debit: '500000.25', kredit: '' }] }),
    );
    d = await validateOpeningBalance(call(co), act(d));
    d = await approveOpeningBalance(call(co, co.u2), act(d));
    const r = await post(co, d);
    assert.equal(r.inventoryPostingId, null);
    assert.deepEqual(await gl(co), {
      BANK: -1_500_000,
      OPENING_OTHER: 500_000.25,
      OPENING_BALANCE_EQUITY: 999_999.75,
    });
  });

  it('dokumen hanya stok, termasuk harga 0, tanpa jurnal lain', async () => {
    const co = await company();
    let d = await create(co, TODAY);
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,5,0']));
    const pv = await previewOpeningBalance(call(co), { openingBalanceId: d.openingBalanceId });
    assert.deepEqual(pv.warnings, [{ code: 'ZERO_UNIT_COST', count: 1 }]);
    d = await validateOpeningBalance(call(co), act(d));
    d = await approveOpeningBalance(call(co, co.u2), act(d));
    const r = await post(co, d);
    assert.equal(r.journalEntryId, null);
    assert.equal(await count(co, 'journal_entries'), 0);
    assert.equal((await listOpeningBalances(call(co))).blocker, 'ALREADY_POSTED');
  });

  it('AT-OPB-03: transaksi operasional menutup saldo awal; jurnal manual tidak', async () => {
    const byStock = await company();
    const open = await ready(byStock);
    await adjustment(byStock);
    await rejectsCode(post(byStock, open), 'OPENING_BALANCE_NOT_ALLOWED', 'stok', 'STOCK_POSTING');
    assert.equal(
      (await getOpeningBalance(call(byStock), { openingBalanceId: open.openingBalanceId })).status,
      'APPROVED',
      'gagal posting tidak mengubah status',
    );

    const byReceipt = await company();
    const doc = await create(byReceipt);
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(
        `INSERT INTO payment_receipts (id, tenant_id, company_id, payment_id, proof_id, amount,
            cash_bank_account_id, transfer_date, sender_name, checklist, journal_entry_id, recorded_by_user_id)
         VALUES ($1, $2, $3, $1, $1, 1000, $1, current_date, 'Uji',
            '{"amount": true, "date": true, "account": true, "sender": true}', $1, $4)`,
        [randomUUID(), tenantId, byReceipt.companyId, byReceipt.u1],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await rejectsCode(
      validateOpeningBalance(call(byReceipt), act(doc)),
      'OPENING_BALANCE_NOT_ALLOWED',
      'receipt',
      'PAYMENT_RECEIPT',
    );

    const manual = await company();
    const ids = (
      await q(
        `SELECT id FROM accounts WHERE company_id = $1 AND code IN ('6-1300', '1-1100') ORDER BY code DESC`,
        [manual.companyId],
      )
    ).rows.map((r) => r.id);
    const j = await createManualJournal(call(manual), {
      description: 'Biaya admin',
      lines: [
        { accountId: ids[0], debit: '1000', credit: '0' },
        { accountId: ids[1], debit: '0', credit: '1000' },
      ],
      idempotencyKey: key(),
    });
    const step = (fn, user, x) =>
      fn(call(manual, user), {
        journalEntryId: x.id,
        expectedUpdatedAt: x.updatedAt,
        idempotencyKey: key(),
      });
    await step(approveManualJournal, manual.u2, await step(submitManualJournal, manual.u1, j));
    // Jurnal pertama mengunci tahun buku: cut-over bulan lalu tertutup (AT-OPB-11).
    await rejectsCode(
      create(manual),
      'VALIDATION_FAILED',
      'sebelum periode pertama',
      'BEFORE_FIRST_PERIOD',
    );
    const d = await create(manual, TODAY);
    const pv = await previewOpeningBalance(call(manual), { openingBalanceId: d.openingBalanceId });
    assert.deepEqual([pv.blocker, pv.warnings], [null, [{ code: 'MANUAL_JOURNALS', count: 1 }]]);
    await cancelOpeningBalance(call(manual), act(d, { reason: 'tidak jadi' }));
    await post(manual, await ready(manual, { cut: TODAY }));
  });

  it('AT-OPB-04 [K]: tidak pernah berhasil setelah transaksi lain, juga tanpa periode berjalan', async () => {
    // Transaksi lain masih terbuka: periodenya sudah ada, atau baru dibentuk olehnya.
    for (const missing of [false, true]) {
      const co = await company();
      // Cut-over hari ini: periode tidak dibangun ulang, sehingga hanya kunci company yang menjaga.
      const d = await ready(co, { cut: missing ? CUT : TODAY });
      if (missing)
        await q(`DELETE FROM accounting_periods WHERE company_id = $1 AND start_date >= $2::date`, [
          co.companyId,
          monthOf(TODAY),
        ]);
      const tx = await pool.connect();
      try {
        await tx.query('BEGIN');
        await tx.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.company_id', $2, true)`,
          [tenantId, co.companyId],
        );
        await adjustment(co, tx);
        const pending = post(co, d);
        pending.catch(() => {});
        await new Promise((r) => setTimeout(r, 400));
        await tx.query('COMMIT');
        await rejectsCode(
          pending,
          'OPENING_BALANCE_NOT_ALLOWED',
          `transaksi lain lebih dulu (periode ${missing ? 'belum' : 'sudah'} ada)`,
          'STOCK_POSTING',
        );
      } finally {
        tx.release();
      }
    }

    let won = 0;
    for (let i = 0; i < 12; i += 1) {
      const c = await company();
      const doc = await ready(c, { stock: i % 2 === 0 });
      // Sepertiga putaran memberi saldo awal kesempatan mulai lebih dulu.
      const wait = () => new Promise((r) => setTimeout(r, i % 3 === 0 ? 60 : 0));
      const [opening, ...others] = await Promise.allSettled([
        post(c, doc),
        wait().then(() => adjustment(c)),
        wait().then(() => adjustment(c, undefined, 'RECEIPT')),
      ]);
      for (const o of others) assert.equal(o.status, 'fulfilled', String(o.reason));
      if (opening.status === 'rejected') {
        assert.equal(opening.reason.code, 'OPENING_BALANCE_NOT_ALLOWED', String(opening.reason));
        continue;
      }
      won += 1;
      const { rows } = await q(
        `SELECT max(journal_number) FILTER (WHERE posting_purpose = 'P-16') AS opening,
                min(journal_number) FILTER (WHERE posting_purpose <> 'P-16') AS other
           FROM journal_entries WHERE company_id = $1`,
        [c.companyId],
      );
      assert.ok(rows[0].opening < rows[0].other, 'saldo awal mendahului transaksi lain');
    }
    assert.ok(won > 0, 'saldo awal menang setidaknya sekali');
  });

  it('AT-OPB-05: CSV angka, judul, pemisah, dan nomor baris', () => {
    const cells = (type, text) => readOpeningCsv(type, text);
    const bom = cells('CASH_BANK', '\uFEFFSaldo;Kode_Kas_Bank\r\n"1,5";BANK-1\r\n\r\n2;"KAS"\r\n');
    assert.deepEqual(bom.errors, []);
    assert.deepEqual(
      bom.rows.map((r) => [r.row, r.cells.kode_kas_bank, r.cells.saldo]),
      [
        [2, 'BANK-1', '1,5'],
        [4, 'KAS', '2'],
      ],
    );
    const message = (type, text) => cells(type, text).errors[0]?.message;
    assert.match(message('CASH_BANK', 'kode_kas_bank\nBANK-1'), /belum ada: saldo/);
    assert.match(message('CASH_BANK', 'kode_kas_bank,saldo,catatan\nBANK-1,1,x'), /tidak dikenal/);
    assert.match(message('CASH_BANK', 'kode_kas_bank,saldo,saldo\nBANK-1,1,2'), /ganda/);
    assert.match(message('CASH_BANK', 'kode_kas_bank,saldo\n'), /tidak berisi baris/);
    assert.match(message('CASH_BANK', 'kode_kas_bank,saldo\n"BANK-1,1'), /kutip/);
    // Desimal koma tanpa kutip menggeser kolom: ditolak, bukan dibaca salah.
    assert.match(message('CASH_BANK', 'kode_kas_bank,saldo\nBANK-1,1,5'), /berbeda dari judul/);
    assert.match(message('OTHER', 'kode_akun,debit,kredit\n1-2000,0,5,'), /berbeda dari judul/);
    for (const bad of ['"12"345', '"INV"7'])
      assert.match(message('CASH_BANK', `kode_kas_bank,saldo\n${bad},1`), /kutip/);
    const many = Array.from({ length: 51 }, (_, i) => `K${i},1`).join('\n');
    assert.match(message('CASH_BANK', `kode_kas_bank,saldo\n${many}`), /Maksimal 50/);
    for (const type of ['STOCK', 'AP_OPEN', 'GRNI_OPEN', 'CUSTOMER_DEPOSIT', 'CASH_BANK', 'OTHER'])
      assert.deepEqual(cells(type, openingTemplate(type).content).errors, [], `template ${type}`);
  });

  it('AT-OPB-05: isi baris diperiksa seluruhnya; ada galat → tidak ada yang disimpan', async () => {
    const co = await company();
    await sku(co, ['JASA'], false);
    let d = await create(co);
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,"0,125",10']));
    const err = await rejectsCode(
      load(
        co,
        d,
        'STOCK',
        stockCsv(co, [
          'KOPI-A,1.500,10', // 2 ambigu
          'KOPI-A,"1.500.000",10', // 3 pemisah ribuan
          'kopi-a,1,10', // 4 beda huruf besar
          'JASA,1,10', // 5 tidak dilacak
          'KOPI-B,0,-1', // 6 dua galat
          'KOPI-B,1.1234567,1', // 7 terlalu presisi
          'Kopi-a,1,1', // 8 sah
          'Kopi-a,2,1', // 9 ganda
          ',1,Rp5', // 10
        ]),
      ),
      'VALIDATION_FAILED',
      'baris salah',
      'IMPORT_ERRORS',
    );
    const got = err.details.rowErrors.map((e) => `${e.row}:${e.column}`);
    assert.deepEqual(got, [
      '2:qty',
      '3:qty',
      '4:kode_sku',
      '5:kode_sku',
      '6:qty',
      '6:harga_per_satuan',
      '7:qty',
      '9:kode_sku',
      '10:kode_sku',
      '10:harga_per_satuan',
    ]);
    assert.match(err.details.rowErrors[0].message, /1500 atau 1\.5000/);
    assert.equal(err.details.errorCount, 10);
    const kept = await listOpeningLines(call(co), { ...act(d), lineType: 'STOCK' });
    assert.deepEqual(
      kept.items.map((l) => [l.row, l.cells.kode_sku, l.cells.qty, l.amount]),
      [[2, 'KOPI-A', '0.125000', '1.2500']],
    );

    const ap = await rejectsCode(
      load(
        co,
        d,
        'AP_OPEN',
        [
          'tipe_supplier,nama_supplier,nomor_tagihan,tanggal_tagihan,jatuh_tempo,sisa',
          `COURIER,PT Bahan Baku,A,${CUT},${CUT},1`, // 2 tipe salah
          `GOODS,PT Bahan Baku,B,${TODAY},2099-01-01,1`, // 3 setelah cut-over
          `GOODS,PT Bahan Baku,C,30/02/2026,2099-01-01,1`, // 4 tanggal tidak ada
          `GOODS,PT Bahan Baku,D,${CUT},2020-01-01,0`, // 5 jatuh tempo, sisa
          `GOODS,PT Bahan Baku,E\u200B,0001-01-01,2099-01-01,1`, // 6 karakter tak terlihat, tahun
        ].join('\n'),
      ),
      'VALIDATION_FAILED',
      'utang salah',
    );
    assert.deepEqual(
      ap.details.rowErrors.map((e) => `${e.row}:${e.column}`),
      [
        '2:nama_supplier',
        '3:tanggal_tagihan',
        '4:tanggal_tagihan',
        '5:sisa',
        '5:jatuh_tempo',
        '6:nomor_tagihan',
        '6:tanggal_tagihan',
      ],
    );
    await rejectsCode(
      load(co, d, 'CUSTOMER_DEPOSIT', 'nomor_order,jumlah\nSO-2026-000001,1000'),
      'VALIDATION_FAILED',
      'pesanan tidak dikenal',
    );
    // Impor ulang mengganti; isian kosong menghapus.
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-B,1,1']));
    assert.equal(d.lineCount, 1);
    d = await setOpeningLines(call(co), act(d, { lineType: 'STOCK', rows: [] }));
    const pv = await previewOpeningBalance(call(co), { openingBalanceId: d.openingBalanceId });
    assert.deepEqual(
      pv.problems.map((p) => p.code),
      ['NO_LINES'],
    );
    await rejectsCode(
      validateOpeningBalance(call(co), act(d)),
      'VALIDATION_FAILED',
      'dokumen kosong',
      'NO_LINES',
    );
  });

  it('data yang berubah setelah impor tertangkap saat validasi dan posting', async () => {
    const co = await company();
    const d = await ready(co);
    const { rows } = await q(
      `SELECT id, name, updated_at FROM suppliers WHERE company_id = $1 AND supplier_type = 'GOODS'`,
      [co.companyId],
    );
    await updateSupplier(call(co), {
      supplierId: rows[0].id,
      expectedUpdatedAt: rows[0].updated_at.toISOString(),
      name: rows[0].name,
      paymentTermDays: 14,
      status: 'INACTIVE',
      idempotencyKey: key(),
    });
    const err = await rejectsCode(
      post(co, d),
      'VALIDATION_FAILED',
      'supplier nonaktif',
      'OPENING_LINES_INVALID',
    );
    assert.deepEqual(
      err.details.rowErrors.map((e) => [e.lineType, e.column]),
      [['AP_OPEN', 'nama_supplier']],
    );
    assert.equal(await count(co, 'journal_entries'), 0);
    // Cut-over dimundurkan: tagihan jadi sesudah cut-over.
    let r = await reopenOpeningBalance(call(co), act(d));
    r = await setOpeningCutOverDate(call(co), act(r, { cutOverDate: EARLIER }));
    const e2 = await rejectsCode(
      validateOpeningBalance(call(co), act(r)),
      'VALIDATION_FAILED',
      'tanggal',
    );
    assert.ok(e2.details.rowErrors.some((e) => e.column === 'tanggal_tagihan'));
  });

  it('penonaktifan supplier yang belum commit ditunggu, lalu posting ditolak', async () => {
    const co = await company();
    const d = await ready(co);
    const tx = await admin.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(
        `UPDATE suppliers SET status = 'INACTIVE' WHERE company_id = $1 AND supplier_type = 'GOODS'`,
        [co.companyId],
      );
      const pending = post(co, d);
      pending.catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      await tx.query('COMMIT');
      await rejectsCode(pending, 'VALIDATION_FAILED', 'supplier nonaktif', 'OPENING_LINES_INVALID');
    } finally {
      tx.release();
    }
  });

  it('AT-OPB-06: pembuat, pengimpor, dan pemvalidasi tidak menyetujui', async () => {
    const co = await company();
    let d = await create(co);
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,1,1']));
    d = await load(co, d, 'CASH_BANK', 'kode_kas_bank,saldo\nBANK-1,5', co.u2);
    d = await validateOpeningBalance(call(co), act(d));
    // Dua pemegang izin sama-sama mengisi: keduanya ditolak (DEC-R1A-81).
    await rejectsCode(approveOpeningBalance(call(co), act(d)), 'FORBIDDEN', 'u1');
    const err = await rejectsCode(
      approveOpeningBalance(call(co, co.u2), act(d)),
      'FORBIDDEN',
      'u2',
      'MAKER_CHECKER',
    );
    assert.deepEqual(
      err.details.makers.find((m) => m.name === 'Budi'),
      { name: 'Budi', parts: ['CASH_BANK'] },
    );
    d = await reopenOpeningBalance(call(co, co.u2, [APPROVE]), act(d));
    d = await load(co, d, 'CASH_BANK', 'kode_kas_bank,saldo\nBANK-1,5');
    d = await validateOpeningBalance(call(co), act(d));
    d = await approveOpeningBalance(call(co, co.u2), act(d));
    // Mengubah tanggal atau mengosongkan jenis baris juga membuat orang itu pembuat.
    d = await reopenOpeningBalance(call(co), act(d));
    d = await setOpeningCutOverDate(call(co, co.u2), act(d, { cutOverDate: EARLIER }));
    d = await validateOpeningBalance(call(co), act(d));
    await rejectsCode(
      approveOpeningBalance(call(co, co.u2), act(d)),
      'FORBIDDEN',
      'pengubah tanggal',
    );
    d = await reopenOpeningBalance(call(co), act(d));
    d = await setOpeningCutOverDate(call(co), act(d, { cutOverDate: CUT }));
    d = await setOpeningLines(call(co, co.u2), act(d, { lineType: 'CASH_BANK', rows: [] }));
    d = await validateOpeningBalance(call(co), act(d));
    await rejectsCode(
      approveOpeningBalance(call(co, co.u2), act(d)),
      'FORBIDDEN',
      'pengosong baris',
    );
    d = await reopenOpeningBalance(call(co), act(d));
    d = await load(co, d, 'CASH_BANK', 'kode_kas_bank,saldo\nBANK-1,5');
    d = await validateOpeningBalance(call(co), act(d));
    d = await approveOpeningBalance(call(co, co.u2), act(d));
    // Membuka kembali menghapus persetujuan.
    d = await reopenOpeningBalance(call(co), act(d));
    await rejectsCode(post(co, d), 'INVALID_STATE_TRANSITION', 'posting tanpa persetujuan');
    d = await validateOpeningBalance(call(co, co.u2), act(d));
    await rejectsCode(approveOpeningBalance(call(co, co.u2), act(d)), 'FORBIDDEN', 'pemvalidasi');

    const solo = await company({ holders: 1 });
    let s = await create(solo);
    s = await load(solo, s, 'STOCK', stockCsv(solo, ['KOPI-A,1,1']));
    s = await validateOpeningBalance(call(solo), act(s));
    s = await approveOpeningBalance(call(solo), act(s));
    assert.equal((await getOpeningBalance(call(solo), s)).selfApproved, true);
    const { rows } = await q(
      `SELECT flags FROM audit_logs WHERE company_id = $1 AND action = 'opening_balance.approved'`,
      [solo.companyId],
    );
    assert.ok(JSON.stringify(rows[0].flags).includes('SELF_APPROVED'));
    await post(solo, s);
  });

  it('izin, tanggal, versi, replay, dan kebijakan posting', async () => {
    const co = await company({ approve: false });
    const only = (k) => call(co, co.u1, [k]);
    const input = { cutOverDate: CUT, idempotencyKey: key() };
    await rejectsCode(createOpeningBalance(only('accounting.read'), input), 'FORBIDDEN', 'buat');
    const later = day(new Date(Date.now() + 2 * 86_400_000));
    for (const bad of [later, `${Number(TODAY.slice(0, 4)) - 2}-06-30`, '2026-02-30'])
      await rejectsCode(create(co, bad), 'VALIDATION_FAILED', bad);
    const d = await createOpeningBalance(call(co), input);
    assert.deepEqual(await createOpeningBalance(call(co), input), d, 'replay');
    await rejectsCode(create(co), 'CONFLICT', 'dokumen terbuka kedua', 'OPENING_BALANCE_OPEN');
    const next = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,1,1']));
    await rejectsCode(
      load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,2,1'])),
      'CONFLICT',
      'versi lama',
      'STALE_OPENING_BALANCE',
    );
    await rejectsCode(
      approveOpeningBalance(only(IMPORT), act(next)),
      'FORBIDDEN',
      'pengimpor tanpa izin menyetujui',
    );
    let v = await validateOpeningBalance(call(co), act(next));
    v = await approveOpeningBalance(call(co, co.u2), act(v));
    await rejectsCode(postOpeningBalance(only(APPROVE), act(v)), 'FORBIDDEN', 'tanpa izin posting');
    await rejectsCode(post(co, v), 'POLICY_APPROVAL_REQUIRED', 'kebijakan belum disahkan');
    const other = await company();
    await rejectsCode(
      getOpeningBalance(call(other), { openingBalanceId: d.openingBalanceId }),
      'NOT_FOUND',
      'company lain',
    );
  });

  it('AT-OPB-10 [K]: pada batas baris < 10 detik; gagal di tengah tanpa sisa', async () => {
    const co = await company();
    const codes = Array.from({ length: 1000 }, (_, i) => `BULK-${String(i).padStart(4, '0')}`);
    await sku(co, codes);
    let d = await create(co);
    d = await load(
      co,
      d,
      'STOCK',
      stockCsv(
        co,
        codes.map((c, i) => `${c},${i + 1},1234.5`),
      ),
    );
    d = await load(
      co,
      d,
      'AP_OPEN',
      [
        'tipe_supplier,nama_supplier,nomor_tagihan,tanggal_tagihan,jatuh_tempo,sisa',
        ...Array.from(
          { length: 500 },
          (_, i) => `GOODS,PT Bahan Baku,B-${i},${CUT},${CUT},${i + 1}`,
        ),
      ].join('\n'),
    );
    d = await load(
      co,
      d,
      'GRNI_OPEN',
      [
        'nama_supplier,referensi_penerimaan,nilai',
        ...Array.from({ length: 500 }, (_, i) => `PT Bahan Baku,SJ-${i},${i + 1}`),
      ].join('\n'),
    );
    d = await validateOpeningBalance(call(co), act(d));
    d = await approveOpeningBalance(call(co, co.u2), act(d));

    await q(`CREATE FUNCTION opb_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.company_id = '${co.companyId}' THEN RAISE EXCEPTION 'uji gagal'; END IF; RETURN NEW; END $$`);
    const tables = [
      'inventory_cost_ledger',
      'journal_lines',
      'supplier_bills',
      'opening_grni_items',
    ];
    try {
      for (const t of tables) {
        await q(
          `CREATE TRIGGER opb_test_fail BEFORE INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION opb_test_fail()`,
        );
        await assert.rejects(post(co, d), /uji gagal/, t);
        await q(`DROP TRIGGER opb_test_fail ON ${t}`);
        for (const x of [...tables, 'inventory_movements', 'journal_entries'])
          assert.equal(await count(co, x), 0, `${t}: sisa di ${x}`);
      }
    } finally {
      for (const t of tables) await q(`DROP TRIGGER IF EXISTS opb_test_fail ON ${t}`);
      await q(`DROP FUNCTION opb_test_fail()`);
    }
    const t0 = performance.now();
    await post(co, d);
    const ms = performance.now() - t0;
    assert.ok(ms < 10_000, `posting ${Math.round(ms)} ms`);
    const g = await gl(co);
    assert.equal(Number((await openPayablesReport(call(co))).total), -g.ACCOUNTS_PAYABLE);
    assert.equal(Number((await openGrniReport(call(co))).total), -g.GRNI);
    const { rows } = await q(
      `SELECT sum(inventory_value)::float8 AS v FROM inventory_cost_balances WHERE company_id = $1`,
      [co.companyId],
    );
    assert.equal(rows[0].v, g.INVENTORY);
    console.log(`posting batas penuh: ${Math.round(ms)} ms`);
  });
});

// ---------------------------------------------------------------------------
// Pesanan lama yang sudah dibayar (14 §4, §6, §7)
// ---------------------------------------------------------------------------

const store = new MemoryObjectStore();

/** Company dengan storefront order manual, metode ambil dan kirim, dan id SKU. */
async function shop(options) {
  const co = await company(options);
  const [channel, sf] = [key(), key()];
  co.pickup = key();
  co.flat = key();
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'Order manual', $4)`,
    [channel, tenantId, co.companyId, co.u1],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
     VALUES ($1, $2, $3, $4, 'Order manual', 'MANUAL_ORDER', $5)`,
    [sf, tenantId, co.companyId, channel, co.u1],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, pickup_note, flat_fee, created_by)
     VALUES ($1, $3, $4, $5, 'AMBIL', 'Ambil', 'PICKUP', 'Gudang', NULL, $6),
            ($2, $3, $4, $5, 'KURIR', 'Kurir', 'FLAT_RATE', NULL, 15000, $6)`,
    [co.pickup, co.flat, tenantId, co.companyId, sf, co.u1],
  );
  await sku(co, ['JASA'], false);
  const { rows } = await q(`SELECT id, sku_code FROM skus WHERE company_id = $1`, [co.companyId]);
  co.sku = Object.fromEntries(rows.map((r) => [r.sku_code, r.id]));
  return co;
}

const ADDRESS = {
  recipientName: 'Ani Lestari',
  phone: '081234567891',
  line1: 'Jl. Melati 5',
  district: 'Coblong',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: '40132',
};
/** `lines`: [kode SKU, qty, harga]. */
const oldInput = (co, lines, fee = '20000', extra = {}) => ({
  opening: true,
  customer: {
    email: `ani-${key().slice(0, 6)}@contoh.test`,
    fullName: 'Ani Lestari',
    phone: '081234567891',
  },
  shippingMethodId: fee === null ? co.pickup : co.flat,
  shippingFee: fee ?? '0',
  ...(fee === null ? {} : { address: ADDRESS }),
  lines: lines.map(([code, qty, unitPrice]) => ({ skuId: co.sku[code], qty, unitPrice })),
  idempotencyKey: key(),
  ...extra,
});
const oldOrder = (co, lines, fee, user = co.u1) =>
  createOpeningOrder(call(co, user), oldInput(co, lines, fee));

/** Dokumen berisi stok, utang, dan pesanan lama; siap diposting. */
async function readyWith(co, orders, { stock = ['KOPI-A,3000,100000', 'KOPI-B,2000,50000'] } = {}) {
  let d = await create(co);
  d = await load(co, d, 'STOCK', stockCsv(co, stock));
  d = await load(
    co,
    d,
    'AP_OPEN',
    `tipe_supplier;nama_supplier;nomor_tagihan;tanggal_tagihan;jatuh_tempo;sisa\nGOODS;PT Bahan Baku;INV-7;2020-01-05;31/12/2099;120000000`,
  );
  d = await load(co, d, 'CASH_BANK', 'kode_kas_bank,saldo\nBANK-1,80000000');
  d = await load(
    co,
    d,
    'GRNI_OPEN',
    'nama_supplier,referensi_penerimaan,nilai\nPT Bahan Baku,SJ-1,2500000',
  );
  d = await load(co, d, 'CUSTOMER_DEPOSIT', depositCsv(orders));
  d = await validateOpeningBalance(call(co), act(d));
  return approveOpeningBalance(call(co, co.u2), act(d));
}
const depositCsv = (orders) =>
  [
    'nomor_order,jumlah',
    ...orders.map((o) => `${o.orderNumber.toLowerCase()},${Number(o.totals.total)}`),
  ].join('\n');
const reverse = (co, d, extra = {}) =>
  reverseOpeningBalance(call(co, co.u2), act(d, { reason: 'salah isi', ...extra }));

const fulfillments = async (co, orderId) => {
  const { rows } = await q(
    `SELECT id FROM fulfillments WHERE order_id = $1 AND status <> 'CANCELLED' ORDER BY created_at, id`,
    [orderId],
  );
  return Promise.all(rows.map((r) => getFulfillment(call(co), { fulfillmentId: r.id })));
};
const fact = (f, extra = {}) => ({
  fulfillmentId: f.id,
  expectedUpdatedAt: f.updatedAt,
  idempotencyKey: key(),
  ...extra,
});
const deliver = async (co, f) =>
  handOverFulfillment(call(co), fact(await allocateFulfillment(call(co), fact(f))));

/** Σ subledger = GL untuk semua control account (14 §10 AT-OPB-08). */
async function assertSubledgers(co, label) {
  const g = await gl(co);
  const { rows } = await q(
    `SELECT (SELECT coalesce(sum(inventory_value), 0)::float8 FROM inventory_cost_balances
              WHERE company_id = $1) AS stock,
            (SELECT coalesce(sum(goods_amount), 0)::float8 FROM opening_deposits
              WHERE company_id = $1 AND reversed_at IS NULL) AS deposit`,
    [co.companyId],
  );
  assert.equal(rows[0].stock, g.INVENTORY ?? 0, `${label}: persediaan`);
  assert.equal(rows[0].deposit, 0 - (g.CUSTOMER_DEPOSIT ?? 0), `${label}: deposit`);
  for (const [report, purpose] of [
    [openPayablesReport, 'ACCOUNTS_PAYABLE'],
    [openGrniReport, 'GRNI'],
    [openPassThroughReport, 'SHIPPING_PASS_THROUGH'],
  ])
    assert.equal(
      Number((await report(call(co))).total),
      0 - (g[purpose] ?? 0),
      `${label}: ${purpose}`,
    );
  return g;
}

describe('S10a pesanan lama, koreksi, dan peringatan', () => {
  it('AT-OPB-07: draft berharga ketikan; order.place menolak; terkunci setelah validasi', async () => {
    const co = await shop();
    const bad = async (label, extra, reason) =>
      rejectsCode(
        createOpeningOrder(call(co), oldInput(co, [['KOPI-A', 1, '1000']], '5000', extra)),
        'VALIDATION_FAILED',
        label,
        reason,
      );
    await bad('harga pecahan', { lines: [{ skuId: co.sku['KOPI-A'], qty: 1, unitPrice: '10.5' }] });
    await bad('tanpa harga', { lines: [{ skuId: co.sku['KOPI-A'], qty: 1 }] });
    await bad('ongkir minus', { shippingFee: '-1' });
    await bad('ambil di tempat berongkir', { shippingMethodId: co.pickup });
    await bad('total nol', {
      shippingFee: '0',
      lines: [{ skuId: co.sku['KOPI-A'], qty: 1, unitPrice: '0' }],
    });
    await rejectsCode(
      createManualOrder(call(co), oldInput(co, [['KOPI-A', 1, '1']])),
      'VALIDATION_FAILED',
      'lewat jalur biasa',
    );
    await rejectsCode(
      createManualOrder(call(co), {
        ...oldInput(co, [['KOPI-A', 1, '1']]),
        opening: false,
        shippingFee: undefined,
      }),
      'VALIDATION_FAILED',
      'harga ketikan di order biasa',
    );

    // Harga 777 tidak ada di price list; draf diubah orang kedua, yang ikut menjadi pembuat.
    let o = await oldOrder(co, [
      ['KOPI-A', 2, '777'],
      ['JASA', 1, '0'],
    ]);
    assert.equal(o.totals.total, '21554.0000');
    o = await updateManualOrderDraft(call(co, co.u2), {
      ...oldInput(co, [['KOPI-A', 3, '777']], '10000'),
      orderId: o.orderId,
      expectedUpdatedAt: o.updatedAt,
    });
    assert.equal(o.totals.total, '12331.0000');
    await rejectsCode(
      placeManualOrder(call(co), {
        orderId: o.orderId,
        expectedTotal: o.totals.total,
        idempotencyKey: key(),
      }),
      'CONFLICT',
      'order.place',
      'OPENING_ORDER',
    );
    const normal = { ...oldInput(co, [['KOPI-A', 1]]), opening: undefined, shippingFee: undefined };
    await rejectsCode(
      updateManualOrderDraft(call(co), {
        ...normal,
        orderId: o.orderId,
        expectedUpdatedAt: o.updatedAt,
      }),
      'VALIDATION_FAILED',
      'menjadi order biasa',
    );
    const ctx = await getManualOrderContext(call(co));
    assert.deepEqual(
      ctx.drafts.map((x) => [x.isOpening, x.openingLocked]),
      [[true, false]],
    );

    let d = await create(co);
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,2,1000']));
    const preview = () => previewOpeningBalance(call(co), { openingBalanceId: d.openingBalanceId });
    assert.deepEqual(
      (await preview()).warnings,
      [{ code: 'UNLISTED_ORDERS', count: 1, orderNumbers: [o.orderNumber] }],
      'pesanan belum masuk dokumen',
    );
    const wrong = await rejectsCode(
      load(
        co,
        d,
        'CUSTOMER_DEPOSIT',
        `nomor_order,jumlah\n${o.orderNumber},12330\nSO-1999-000001,5\n${o.orderNumber},12331`,
      ),
      'VALIDATION_FAILED',
      'deposit salah',
      'IMPORT_ERRORS',
    );
    assert.deepEqual(
      wrong.details.rowErrors.map((e) => [e.row, e.column, e.reason]),
      [
        [2, 'jumlah', 'AMOUNT_MISMATCH'],
        [3, 'nomor_order', undefined],
        [4, 'nomor_order', undefined],
      ],
    );
    assert.match(wrong.details.rowErrors[0].message, /: 12331, bukan 12330$/);
    d = await load(co, d, 'CUSTOMER_DEPOSIT', depositCsv([o]));
    const pv = await preview();
    assert.deepEqual(pv.warnings, []);
    assert.deepEqual(pv.problems[0].shortages, [
      { skuId: co.sku['KOPI-A'], skuCode: 'KOPI-A', shortage: '1.000000' },
    ]);
    assert.match(pv.problems[0].message, /KOPI-A kurang 1$/);
    await rejectsCode(
      validateOpeningBalance(call(co), act(d)),
      'INSUFFICIENT_STOCK',
      'stok kurang',
    );
    d = await load(co, d, 'STOCK', stockCsv(co, ['KOPI-A,3,1000']));
    d = await validateOpeningBalance(call(co), act(d));

    const discard = () =>
      discardManualOrderDraft(call(co), { orderId: o.orderId, idempotencyKey: key() });
    await rejectsCode(discard(), 'CONFLICT', 'buang draf terkunci', 'ORDER_IN_OPENING_BALANCE');
    const maker = await rejectsCode(
      approveOpeningBalance(call(co, co.u2), act(d)),
      'FORBIDDEN',
      'pengetik pesanan',
      'MAKER_CHECKER',
    );
    assert.ok(maker.details.makers.some((m) => m.name === 'Budi' && m.parts.includes('ORDERS')));
    d = await reopenOpeningBalance(call(co), act(d));
    await discard();
    await rejectsCode(
      validateOpeningBalance(call(co), act(d)),
      'VALIDATION_FAILED',
      'pesanan dibuang',
      'OPENING_LINES_INVALID',
    );
  });

  it('AT-OPB-07 [K]: diposting, diserahkan bertahap, batal sebagian, refund, dan tagihan kurir', async () => {
    const co = await shop();
    const a = await oldOrder(co, [
      ['KOPI-A', 3, '116701'],
      ['JASA', 1, '5000'],
    ]);
    const b = await oldOrder(co, [['KOPI-B', 4, '10000']], null);
    const d = await readyWith(co, [a, b]);
    await post(co, d);
    let g = await assertSubledgers(co, 'setelah posting');
    assert.equal(g.CUSTOMER_DEPOSIT, -(3 * 116701 + 5000 + 40000));
    assert.equal(g.SHIPPING_PASS_THROUGH, -20000);
    assert.equal((await gl(co, CUT)).CUSTOMER_DEPOSIT, g.CUSTOMER_DEPOSIT);

    const view = await getOrder(call(co), { orderId: a.orderId });
    assert.deepEqual(
      [view.status, view.isOpening, view.payment.method, view.payment.status],
      ['CONFIRMED', true, 'OPENING_DEPOSIT', 'PAID'],
    );
    assert.deepEqual(
      view.history.map((h) => [h.toStatus, h.reason]),
      [
        ['PLACED', 'OPENING_BALANCE'],
        ['CONFIRMED', 'OPENING_BALANCE'],
      ],
    );
    assert.equal(view.paymentProofs.openingDeposit.shipping, '20000.0000');
    assert.equal(view.lines[0].warehouseId, co.wh);
    const pay = await getPayment(call(co), { paymentId: view.payment.id });
    assert.deepEqual([pay.method, pay.receipts.length], ['OPENING_DEPOSIT', 0]);

    // Tanpa order.placed, payment.paid, atau email konfirmasi.
    const { rows: ev } = await q(
      `SELECT event_type FROM outbox_events
        WHERE company_id = $1 AND (event_type LIKE 'order.%' OR event_type LIKE 'payment.%')`,
      [co.companyId],
    );
    assert.deepEqual(
      ev.map((e) => e.event_type),
      ['order.confirmed', 'order.confirmed'],
    );

    // Dua kali handover sampai habis: penutup tidak gagal pembulatan.
    let [f] = await fulfillments(co, a.orderId);
    const coffee = f.lines.find((l) => l.skuId === co.sku['KOPI-A']);
    f = await splitFulfillmentFlow(
      call(co),
      fact(f, { lines: [{ fulfillmentLineId: coffee.id, qty: '1' }] }),
    );
    await deliver(co, f);
    const last = await getFulfillment(call(co), { fulfillmentId: f.splitInto[0] });
    assert.equal((await deliver(co, last)).orderStatus, 'FULFILLED');
    g = await gl(co);
    assert.equal(g.CUSTOMER_DEPOSIT, -40000, 'deposit pesanan A habis');

    // Tagihan kurir memakai titipan; selebihnya beban penjual.
    const s = await bookShipment(call(co), {
      fulfillmentId: f.id,
      courierCode: 'JNE',
      trackingNumber: 'JNE00000001',
      idempotencyKey: key(),
    });
    const { rows: courier } = await q(
      `SELECT id FROM suppliers WHERE company_id = $1 AND supplier_type = 'COURIER'`,
      [co.companyId],
    );
    const draft = await saveSupplierBillDraft(call(co), {
      supplierId: courier[0].id,
      billNumber: 'JNE-1',
      billDate: TODAY,
      total: '23000',
      lines: [{ shipmentId: s.id, chargeKind: 'MAIN', amount: '23000' }],
      idempotencyKey: key(),
    });
    await postSupplierBill(call(co), {
      supplierBillId: draft.supplierBillId,
      expectedUpdatedAt: draft.updatedAt,
      idempotencyKey: key(),
    });
    g = await gl(co);
    assert.deepEqual([g.SHIPPING_PASS_THROUGH, g.SHIPPING_EXPENSE_SELLER], [undefined, 3000]);

    // Batal sebagian → refund biasa, lalu sisanya diserahkan.
    const current = await getOrder(call(co), { orderId: b.orderId });
    await cancelOrderLines(call(co), {
      orderId: b.orderId,
      expectedUpdatedAt: current.updatedAt,
      lines: [{ orderLineId: current.lines[0].id, qty: '1' }],
      reason: 'stok rusak',
      idempotencyKey: key(),
    });
    const [rest] = await fulfillments(co, b.orderId);
    await deliver(co, rest);
    const { rows: refund } = await q(
      `SELECT id, amount::float8 AS n FROM refunds WHERE order_id = $1`,
      [b.orderId],
    );
    assert.deepEqual(
      refund.map((r) => r.n),
      [10000],
    );
    const ref = async () => getRefund(call(co), { refundId: refund[0].id });
    const { destinationId } = await setRefundDestination(call(co), {
      refundId: refund[0].id,
      expectedUpdatedAt: (await ref()).updatedAt,
      bankName: 'Bank Uji',
      accountNumber: '7654321098',
      accountHolder: 'Ani Lestari',
    });
    await approveRefund(call(co, co.u2), {
      refundId: refund[0].id,
      expectedUpdatedAt: (await ref()).updatedAt,
      destinationId,
      idempotencyKey: key(),
    });
    g = await gl(co);
    assert.deepEqual([g.CUSTOMER_DEPOSIT, g.REFUND_PAYABLE], [undefined, -10000]);
  });

  it('AT-OPB-07 [K]: .voidOrder mengembalikan deposit dan titipan ke 0 tanpa refund', async () => {
    const co = await shop();
    const o = await oldOrder(co, [['KOPI-A', 1, '50000']]);
    const other = await oldOrder(co, [['KOPI-A', 1, '7000']], null);
    const d = await readyWith(co, [o, other]);
    const posted = await post(co, d);
    const before = await gl(co);
    const input = async (id, extra = {}) => ({
      orderId: id,
      expectedUpdatedAt: (await getOrder(call(co), { orderId: id })).updatedAt,
      reason: 'uangnya tidak pernah masuk',
      idempotencyKey: key(),
      ...extra,
    });
    await rejectsCode(
      voidOpeningOrder(call(co, co.u1, [IMPORT]), await input(o.orderId)),
      'FORBIDDEN',
      'tanpa izin menyetujui',
    );
    await rejectsCode(
      voidOpeningOrder(
        call(co),
        await input(o.orderId, { expectedUpdatedAt: '2020-01-01T00:00:00Z' }),
      ),
      'CONFLICT',
      'versi lama',
      'STALE_ORDER',
    );
    await voidOpeningOrder(call(co), await input(o.orderId));
    const g = await assertSubledgers(co, 'setelah voidOrder');
    assert.deepEqual([g.CUSTOMER_DEPOSIT, g.SHIPPING_PASS_THROUGH], [-7000, undefined]);
    assert.equal(g.OPENING_BALANCE_EQUITY, before.OPENING_BALANCE_EQUITY - 70000);
    const view = await getOrder(call(co), { orderId: o.orderId });
    assert.deepEqual([view.status, view.payment.status], ['CANCELLED', 'CANCELLED']);
    assert.equal(await count(co, 'refunds'), 0);
    const { rows } = await q(
      `SELECT sum(quantity_reserved)::float8 AS r FROM inventory_balances WHERE company_id = $1`,
      [co.companyId],
    );
    assert.equal(rows[0].r, 1, 'hanya reservasi pesanan lain yang tersisa');

    await cancelOrder(call(co), {
      orderId: other.orderId,
      reason: 'batal biasa',
      idempotencyKey: key(),
    });
    await rejectsCode(
      voidOpeningOrder(call(co), await input(other.orderId)),
      'REVERSAL_NOT_ALLOWED',
      'sudah dibatalkan',
      'ORDER_STATUS',
    );
    await rejectsCode(
      reverse(co, posted),
      'REVERSAL_NOT_ALLOWED',
      'dokumen dengan pesanan yang dibatalkan',
      'ORDER_STATUS',
    );
  });

  it('AT-OPB-08 [K], AT-OPB-09: pembalikan, salinan, dan dokumen pengganti', async () => {
    const co = await shop();
    const typist = await makeUser('Citra');
    await grant(co, typist);
    const o = await oldOrder(
      co,
      [
        ['KOPI-A', 2, '50000'],
        ['JASA', 1, '1000'],
      ],
      '20000',
      typist,
    );
    const posted = await post(co, await readyWith(co, [o]));
    const before = await gl(co);
    await rejectsCode(
      reverseOpeningBalance(call(co, co.u1, [IMPORT]), act(posted, { reason: 'salah isi' })),
      'FORBIDDEN',
      'tanpa izin menyetujui',
    );
    await rejectsCode(reverse(co, posted, { reason: 'x' }), 'VALIDATION_FAILED', 'alasan pendek');
    const r = await reverse(co, posted);
    assert.equal(r.status, 'REVERSED');
    assert.deepEqual([await gl(co, CUT), await gl(co)], [{}, {}], 'saldo cut-over dan hari ini');
    await assertSubledgers(co, 'setelah pembalikan');
    const doc = await getOpeningBalance(call(co), act(r));
    assert.deepEqual([doc.reversedByName, doc.reversalReason], ['Budi', 'salah isi']);
    const { rows: stock } = await q(
      `SELECT sum(quantity_on_hand)::float8 AS h, sum(quantity_reserved)::float8 AS r
         FROM inventory_balances WHERE company_id = $1`,
      [co.companyId],
    );
    assert.deepEqual(stock, [{ h: 0, r: 0 }]);
    const { rows: states } = await q(
      `SELECT (SELECT status FROM supplier_bills WHERE company_id = $1) AS bill,
              (SELECT status FROM orders WHERE company_id = $1) AS "order",
              (SELECT status FROM payments WHERE company_id = $1) AS payment,
              (SELECT count(*)::int FROM refunds WHERE company_id = $1) AS refunds,
              (SELECT count(*)::int FROM outbox_events WHERE company_id = $1
                 AND event_type = 'order.cancelled') AS events`,
      [co.companyId],
    );
    assert.deepEqual(states, [
      { bill: 'VOID', order: 'CANCELLED', payment: 'CANCELLED', refunds: 0, events: 0 },
    ]);

    await rejectsCode(
      copyReversedOpeningBalance(call(co, co.u1, [IMPORT]), act(r)),
      'FORBIDDEN',
      'salin pesanan tanpa order.createManual',
    );
    let d = await copyReversedOpeningBalance(call(co), act(r));
    const lines = await listOpeningLines(call(co), { ...act(d), lineType: 'CUSTOMER_DEPOSIT' });
    assert.equal(lines.items[0].amount, '121000.0000');
    assert.notEqual(lines.items[0].cells.nomor_order, o.orderNumber);
    d = await validateOpeningBalance(call(co), act(d));
    await rejectsCode(
      approveOpeningBalance(call(co, typist), act(d)),
      'FORBIDDEN',
      'pengetik harga asal tetap pembuat',
      'MAKER_CHECKER',
    );
    d = await approveOpeningBalance(call(co, co.u2), act(d));
    await post(co, d);
    assert.deepEqual(await assertSubledgers(co, 'dokumen pengganti'), before);
  });

  it('AT-OPB-09: pembalikan ditolak setelah pekerjaan, refund, void bill, atau reservasi lain', async () => {
    const make = async () => {
      const co = await shop();
      const o = await oldOrder(co, [['KOPI-A', 2, '50000']]);
      return { co, o, d: await post(co, await readyWith(co, [o])) };
    };
    const refuse = (x, reason) =>
      rejectsCode(reverse(x.co, x.d), 'REVERSAL_NOT_ALLOWED', reason, reason);

    let x = await make();
    let [f] = await fulfillments(x.co, x.o.orderId);
    await allocateFulfillment(call(x.co), fact(f));
    await refuse(x, 'ORDER_STATUS');

    // Refund disisipkan langsung: lewat aplikasi, refund selalu datang bersama pembatalan baris.
    x = await make();
    await q(
      `INSERT INTO refunds (id, tenant_id, company_id, order_id, payment_id, amount, reason,
          created_actor_type, created_by_user_id, shipping_amount)
       SELECT gen_random_uuid(), tenant_id, company_id, order_id, id, 1, 'LINE_CANCELLED', 'USER',
              $2, 0 FROM payments WHERE order_id = $1`,
      [x.o.orderId, x.co.u1],
    );
    await refuse(x, 'HAS_REFUND');

    x = await make();
    const { rows } = await q(`SELECT id, updated_at FROM supplier_bills WHERE company_id = $1`, [
      x.co.companyId,
    ]);
    const bill = (extra) => ({
      supplierBillId: rows[0].id,
      expectedUpdatedAt: rows[0].updated_at.toISOString(),
      idempotencyKey: key(),
      ...extra,
    });
    const early = await rejectsCode(
      recordSupplierPayment(
        call(x.co),
        bill({
          cashBankAccountId: (
            await q(`SELECT id FROM cash_bank_accounts WHERE company_id = $1 AND kind = 'BANK'`, [
              x.co.companyId,
            ])
          ).rows[0].id,
          paidOn: '2020-02-01',
          amount: '1',
          reference: 'TRF',
        }),
      ),
      'VALIDATION_FAILED',
      'dibayar sebelum cut-over',
    );
    assert.match(JSON.stringify(early.details), new RegExp(CUT));
    await rejectsCode(
      voidSupplierBill(
        call(x.co, x.co.u1, ['purchasing.bill.manage']),
        bill({ reason: 'tidak pernah ada' }),
      ),
      'FORBIDDEN',
      'void utang saldo awal oleh Purchasing',
    );
    const before = await gl(x.co);
    await voidSupplierBill(call(x.co), bill({ reason: 'tidak pernah ada' }));
    const g = await assertSubledgers(x.co, 'void bill saldo awal');
    assert.equal(g.ACCOUNTS_PAYABLE, undefined);
    assert.equal(g.OPENING_BALANCE_EQUITY, before.OPENING_BALANCE_EQUITY - 120_000_000);
    assert.equal((await gl(x.co, CUT)).ACCOUNTS_PAYABLE, -120_000_000, 'periode berjalan');
    await refuse(x, 'BILL_CHANGED');

    x = await make();
    await q(
      `UPDATE cash_bank_accounts SET show_for_transfer = true, account_holder = 'PT',
          bank_name = 'Bank', account_number = '1' WHERE company_id = $1 AND kind = 'BANK'`,
      [x.co.companyId],
    );
    const m = await createManualOrder(call(x.co), {
      ...oldInput(x.co, [['KOPI-B', 1]], null),
      opening: undefined,
      shippingFee: undefined,
      lines: [{ skuId: x.co.sku['KOPI-B'], qty: 1 }],
    });
    await placeManualOrder(call(x.co), {
      orderId: m.orderId,
      expectedTotal: m.totals.total,
      idempotencyKey: key(),
    });
    const held = await rejectsCode(
      reverse(x.co, x.d),
      'REVERSAL_NOT_ALLOWED',
      'reservasi',
      'STOCK_RESERVED',
    );
    assert.deepEqual(held.details.reservations, [
      { skuCode: 'KOPI-B', orderNumber: m.orderNumber },
    ]);

    x = await make();
    await adjustment(x.co);
    await refuse(x, 'STOCK_POSTING');
  });

  it('AT-OPB-04 [K]: bersamaan dengan verifikasi pembayaran, handover, dan pembayaran supplier', async () => {
    const outcome = async (promises) => {
      const settled = await Promise.allSettled(promises);
      for (const s of settled)
        if (s.status === 'rejected')
          assert.ok(
            [
              'OPENING_BALANCE_NOT_ALLOWED',
              'REVERSAL_NOT_ALLOWED',
              'INVALID_STATE_TRANSITION',
              'CONFLICT',
            ].includes(s.reason.code),
            `${s.reason.code} ${s.reason.message}`,
          );
      return settled.map((s) => s.status === 'fulfilled');
    };
    for (let i = 0; i < 4; i += 1) {
      // Posting saldo awal vs receipt pertama.
      const co = await shop();
      const { rows: bank } = await q(
        `UPDATE cash_bank_accounts SET show_for_transfer = true, account_holder = 'PT',
            bank_name = 'Bank', account_number = '1'
          WHERE company_id = $1 AND kind = 'BANK' RETURNING id`,
        [co.companyId],
      );
      const m = await createManualOrder(call(co), {
        ...oldInput(co, [], null),
        opening: undefined,
        shippingFee: undefined,
        lines: [{ skuId: co.sku.JASA, qty: 1 }],
      });
      await placeManualOrder(call(co), {
        orderId: m.orderId,
        expectedTotal: m.totals.total,
        idempotencyKey: key(),
      });
      const proof = await uploadStaffProof(
        { ...call(co, co.u2), store },
        {
          orderId: m.orderId,
          idempotencyKey: key(),
          readBody: async () =>
            Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(key())]),
        },
      );
      const { rows: payment } = await q(`SELECT id FROM payments WHERE order_id = $1`, [m.orderId]);
      const o = await oldOrder(co, [['KOPI-A', 1, '1000']]);
      const d = await readyWith(co, [o]);
      const wait = (ms) => new Promise((done) => setTimeout(done, ms));
      const [posted, paid] = await outcome([
        post(co, d),
        wait(i * 15).then(() =>
          recordReceipt(
            { ...call(co), store },
            {
              paymentId: payment[0].id,
              proofId: proof.proofId,
              amount: String(Number(m.totals.total)),
              cashBankAccountId: bank[0].id,
              transferDate: TODAY,
              senderName: 'Ani',
              checklist: { amount: true, date: true, account: true, sender: true },
              idempotencyKey: key(),
            },
          ),
        ),
      ]);
      assert.ok(paid, 'receipt selalu berhasil');
      const { rows: order } = await q(
        `SELECT e.source_type FROM journal_entries e WHERE e.company_id = $1
          ORDER BY e.journal_number`,
        [co.companyId],
      );
      if (posted)
        assert.equal(order.at(-1).source_type, 'PAYMENT_RECEIPT', 'saldo awal lebih dulu');
      else assert.equal(order.length, 1);

      // Pembalikan vs handover dan pembayaran supplier.
      const c2 = await shop();
      const o2 = await oldOrder(c2, [['KOPI-A', 1, '1000']]);
      const d2 = await post(c2, await readyWith(c2, [o2]));
      let [f] = await fulfillments(c2, o2.orderId);
      const { rows: b } = await q(
        `SELECT b.id, b.updated_at, c.id AS bank FROM supplier_bills b
           JOIN cash_bank_accounts c ON c.company_id = b.company_id AND c.kind = 'BANK'
          WHERE b.company_id = $1`,
        [c2.companyId],
      );
      const [reversed, handed, billPaid] = await outcome([
        wait(i * 5).then(() => reverse(c2, d2)),
        deliver(c2, f),
        recordSupplierPayment(call(c2), {
          supplierBillId: b[0].id,
          expectedUpdatedAt: b[0].updated_at.toISOString(),
          cashBankAccountId: b[0].bank,
          paidOn: TODAY,
          amount: '1000',
          reference: 'TRF',
          idempotencyKey: key(),
        }),
      ]);
      assert.ok(!(reversed && (handed || billPaid)), 'dibalik setelah transaksi');
      if (reversed) assert.deepEqual(await gl(c2), {});
    }
  });

  it('AT-OPB-07: batal biasa mengembalikan barang dan ongkir lewat refund', async () => {
    const co = await shop();
    const o = await oldOrder(co, [['KOPI-A', 1, '50000']]);
    await post(co, await readyWith(co, [o]));
    await cancelOrder(call(co), {
      orderId: o.orderId,
      reason: 'batal biasa',
      idempotencyKey: key(),
    });
    const { rows } = await q(
      `SELECT amount::float8 AS a, shipping_amount::float8 AS s FROM refunds WHERE company_id = $1`,
      [co.companyId],
    );
    assert.deepEqual(rows, [{ a: 70000, s: 20000 }]);
  });

  it('AT-OPB-04 [K]: pembalikan mengambil pool stok berurutan, juga antar pesanan', async () => {
    const co = await shop();
    const [low, high] = ['KOPI-A', 'KOPI-B'].sort((a, b) => (co.sku[a] < co.sku[b] ? -1 : 1));
    // Pesanan pertama memakai pool terakhir: melepas per pesanan akan mengunci terbalik.
    const orders = [
      await oldOrder(co, [[high, 1, '1000']], null),
      await oldOrder(co, [[low, 1, '1000']], null),
    ];
    const d = await post(co, await readyWith(co, orders));
    const rival = await admin.connect();
    const lock = (code) =>
      rival.query(
        `SELECT 1 FROM inventory_balances WHERE warehouse_id = $1 AND sku_id = $2 FOR UPDATE`,
        [co.wh, co.sku[code]],
      );
    try {
      await rival.query('BEGIN');
      await rival.query(`SET LOCAL lock_timeout = '500ms'`);
      await lock(low);
      const reversing = reverse(co, d);
      const waiting = async () =>
        (
          await q(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
                AND wait_event_type = 'Lock' AND query LIKE '%inventory_balances%'`,
          )
        ).rows.length > 0;
      for (let i = 0; i < 200 && !(await waiting()); i += 1)
        await new Promise((done) => setTimeout(done, 10));
      assert.ok(await waiting(), 'pembalikan menunggu pool pertama');
      await lock(high);
      await rival.query('COMMIT');
      assert.equal((await reversing).status, 'REVERSED');
    } finally {
      await rival.query('ROLLBACK');
      rival.release();
    }
  });

  it('AT-OPB-10 [K]: 1.000 stok, 500 utang, 500 GRNI, dan 200 pesanan × 5 baris < 10 detik', async () => {
    const co = await shop();
    const codes = Array.from({ length: 1000 }, (_, i) => `BULK-${String(i).padStart(4, '0')}`);
    await sku(co, codes);
    const { rows } = await q(`SELECT id, sku_code FROM skus WHERE company_id = $1`, [co.companyId]);
    co.sku = Object.fromEntries(rows.map((r) => [r.sku_code, r.id]));
    const plain = await createManualOrder(call(co), {
      ...oldInput(co, [], null),
      opening: undefined,
      shippingFee: undefined,
      lines: [{ skuId: co.sku.JASA, qty: 1 }],
    });
    const orders = [];
    for (let i = 0; i < 200; i += 1)
      orders.push(
        await oldOrder(
          co,
          [0, 1, 2, 3, 4].map((n) => [codes[i * 5 + n], 1, String(1000 + i)]),
          i % 2 === 0 ? '9000' : null,
        ),
      );
    const { drafts } = await getManualOrderContext(call(co));
    assert.equal(drafts.filter((x) => x.isOpening).length, 200);
    assert.ok(
      drafts.some((x) => x.orderNumber === plain.orderNumber),
      'draft order biasa tidak tergusur pesanan lama',
    );
    let d = await create(co);
    const rowsOf = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
    d = await load(
      co,
      d,
      'STOCK',
      stockCsv(
        co,
        codes.map((c, i) => `${c},${i + 1},1234.5`),
      ),
    );
    d = await load(
      co,
      d,
      'AP_OPEN',
      [
        'tipe_supplier,nama_supplier,nomor_tagihan,tanggal_tagihan,jatuh_tempo,sisa',
        ...rowsOf(500, (i) => `GOODS,PT Bahan Baku,B-${i},${CUT},${CUT},${i + 1}`),
      ].join('\n'),
    );
    d = await load(
      co,
      d,
      'GRNI_OPEN',
      [
        'nama_supplier,referensi_penerimaan,nilai',
        ...rowsOf(500, (i) => `PT Bahan Baku,SJ-${i},${i + 1}`),
      ].join('\n'),
    );
    d = await load(co, d, 'CUSTOMER_DEPOSIT', depositCsv(orders));
    d = await validateOpeningBalance(call(co), act(d));
    d = await approveOpeningBalance(call(co, co.u2), act(d));

    // Kegagalan di langkah pesanan membatalkan semuanya.
    await q(`CREATE FUNCTION opb_test_fail2() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.company_id = '${co.companyId}' THEN RAISE EXCEPTION 'uji gagal'; END IF; RETURN NEW; END $$`);
    const tables = [
      'inventory_reservations',
      'payments',
      'opening_deposits',
      'shipping_pass_through_entries',
      'fulfillments',
    ];
    try {
      for (const t of tables) {
        await q(
          `CREATE TRIGGER opb_test_fail2 BEFORE INSERT ON ${t} FOR EACH ROW EXECUTE FUNCTION opb_test_fail2()`,
        );
        await assert.rejects(post(co, d), /uji gagal/, t);
        await q(`DROP TRIGGER opb_test_fail2 ON ${t}`);
        for (const x of [...tables, 'journal_entries', 'supplier_bills'])
          assert.equal(await count(co, x), 0, `${t}: sisa di ${x}`);
      }
    } finally {
      for (const t of tables) await q(`DROP TRIGGER IF EXISTS opb_test_fail2 ON ${t}`);
      await q(`DROP FUNCTION opb_test_fail2()`);
    }
    let t0 = performance.now();
    d = await post(co, d);
    const ms = performance.now() - t0;
    assert.ok(ms < 10_000, `posting ${Math.round(ms)} ms`);
    await assertSubledgers(co, 'batas penuh');
    t0 = performance.now();
    await reverse(co, d);
    const back = performance.now() - t0;
    assert.ok(back < 10_000, `pembalikan ${Math.round(back)} ms`);
    assert.deepEqual(await gl(co), {});
    console.log(`batas penuh: posting ${Math.round(ms)} ms, pembalikan ${Math.round(back)} ms`);
  });

  it('AT-OPB-12: .notice hanya boolean; pesanan lama dan ekspor mengikuti statusnya', async () => {
    const co = await shop();
    const notice = (k, scope = 'COMPANY') => {
      const c = call(co);
      c.ctx.permissions = new Set([`${k}@${scope}`]);
      return openingBalanceNotice(c);
    };
    assert.deepEqual(await notice('purchasing.receipt.post', 'WAREHOUSE'), { possible: true });
    assert.deepEqual(await notice(APPROVE), { possible: true });
    await rejectsCode(notice('product.read'), 'FORBIDDEN', 'izin lain');
    const o = await oldOrder(co, [['KOPI-A', 1, '1000']]);
    const d = await post(co, await readyWith(co, [o]));
    assert.deepEqual(await notice('order.createManual'), { possible: false });
    await rejectsCode(
      oldOrder(co, [['KOPI-A', 1, '1000']]),
      'OPENING_BALANCE_NOT_ALLOWED',
      'pesanan lama setelah posting',
      'ALREADY_POSTED',
    );
    const file = await exportOpeningLines(call(co), {
      openingBalanceId: d.openingBalanceId,
      lineType: 'CUSTOMER_DEPOSIT',
    });
    assert.equal(file.rowCount, 1);
    assert.ok(file.content.includes(`${o.orderNumber},21000.0000`), file.content);
    await rejectsCode(
      exportOpeningLines(call(co, co.u1, ['accounting.read']), {
        openingBalanceId: d.openingBalanceId,
        lineType: 'STOCK',
      }),
      'FORBIDDEN',
      'tanpa izin ekspor',
    );
  });
});
