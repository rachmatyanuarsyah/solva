/**
 * R1a S5c — order manual (kontrak docs/contracts/r1a/10-kontrak-pembayaran.md §7.3).
 *
 *   AT-PAY-15  Storefront internal order manual (channel MANUAL); draft (nomor order, tanpa
 *              placed_at/payment/reservasi/token), ubah (expectedUpdatedAt), buang, tempatkan
 *              (PRICE_CHANGED, reservasi, payment PENDING, order.placed tanpa token),
 *              permission order.createManual, idempotency, CONFLICT bila bukan DRAFT, stok
 *              kurang, email customer tanpa tautan dengan reply-to pembuat.
 *
 * Data sintetis. Prasyarat: migration 0001…0020, role app_rw.
 */
/* global process, Buffer, setTimeout */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  configurePolicyGate,
  createManualOrder,
  discardManualOrderDraft,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  getManualOrderContext,
  handleNotificationEvent,
  getPayment,
  placeManualOrder,
  recordReceipt,
  renderNotification,
  runNotificationSendJob,
  seedRegistry,
  updateManualOrderDraft,
  uploadStaffProof,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ACTOR = randomUUID();
const SECRETS = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
let admin;
let pool;

async function q(sql, params) {
  return admin.query(sql, params);
}

async function tenant() {
  const id = randomUUID();
  const plan = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'CO')`, [
    plan,
    `CO-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [id, `co-${id.slice(0, 8)}`, plan],
  );
  return id;
}

/**
 * Company siap checkout: storefront + channel, gudang default, UOM, rekening transfer,
 * pengesahan kebijakan, metode PICKUP + FLAT_RATE (15000).
 */
async function company({ approve = true, transfer = true } = {}) {
  const tenantId = await tenant();
  const co = randomUUID();
  const channel = randomUUID();
  const sf = randomUUID();
  const uom = randomUUID();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT Co', 'Co', 'ACTIVE', $3)`,
    [co, tenantId, ACTOR],
  );
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
    [channel, tenantId, co, ACTOR],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
     VALUES ($1, $2, $3, $4, 'Toko', $5)`,
    [sf, tenantId, co, channel, ACTOR],
  );
  const c = await admin.connect();
  let warehouse;
  try {
    await c.query('BEGIN');
    ({ defaultWarehouseId: warehouse } = await ensureCompanyWarehouses(c, {
      tenantId,
      companyId: co,
      createdBy: ACTOR,
    }));
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [uom, tenantId, co, ACTOR],
  );
  if (transfer) {
    await q(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
          account_number, account_holder, show_for_transfer, created_by)
       VALUES ($1, $2, $3, 'BANK-1', 'BANK', 'Bank', 'Bank Contoh', '1234567890', 'PT Co', true, $4)`,
      [randomUUID(), tenantId, co, ACTOR],
    );
  }
  if (approve) await approval(tenantId, co, 'INTERNAL');
  const pickup = randomUUID();
  const flat = randomUUID();
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'AMBIL', 'Ambil', 'PICKUP', 'Jl. Contoh 1', $5)`,
    [pickup, tenantId, co, sf, ACTOR],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        flat_fee, created_by)
     VALUES ($1, $2, $3, $4, 'KURIR', 'Kurir', 'FLAT_RATE', 15000, $5)`,
    [flat, tenantId, co, sf, ACTOR],
  );
  const site = {
    tenantId,
    companyId: co,
    storefrontId: sf,
    channelId: channel,
    isPrimaryHost: true,
  };
  return { tenantId, co, channel, sf, uom, warehouse, pickup, flat, site };
}

async function approval(tenantId, co, kind) {
  await q(
    `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
        approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
     SELECT $1, $2, $3, v.id, $4, $5, 'Direktur', 'test', 'C.1 sintetis', $5
       FROM posting_policy_versions v
      WHERE v.effective_from <= now() ORDER BY v.version_no DESC LIMIT 1`,
    [randomUUID(), tenantId, co, kind, ACTOR],
  );
}

async function sku(fx, { price = '25000', track = true, stock = 100, cost = null } = {}) {
  const product = randomUUID();
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi Gayo', $4, 'ACTIVE', $5)`,
    [product, fx.tenantId, fx.co, `kopi-${product.slice(0, 8)}`, ACTOR],
  );
  const id = randomUUID();
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, created_by)
     VALUES ($1, $2, $3, $4, $5, '250 g', $6, $7, $8, $9)`,
    [id, fx.tenantId, fx.co, product, `S-${id.slice(0, 8)}`, fx.uom, price, track, ACTOR],
  );
  if (track) {
    await q(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
          quantity_on_hand)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), fx.tenantId, fx.co, fx.warehouse, id, stock],
    );
    if (cost !== null) {
      await q(
        `INSERT INTO inventory_cost_balances (id, tenant_id, company_id, warehouse_id, sku_id,
            inventory_value, average_cost)
         VALUES ($1, $2, $3, $4, $5, 0, $6)`,
        [randomUUID(), fx.tenantId, fx.co, fx.warehouse, id, cost],
      );
    }
  }
  return id;
}

const store = new MemoryObjectStore();
const PERMS = [
  'payment.read@COMPANY',
  'payment.proof.review@COMPANY',
  'payment.recordReceipt@COMPANY',
  'payment.rejectProof@COMPANY',
];

function staff(fx, permissions = PERMS) {
  return {
    pool,
    store,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId: fx.userId,
      tenantId: fx.tenantId,
      companyId: fx.co,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(permissions),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

/** Company siap checkout + akuntansi (COA, BANK-1) + user staf nyata. */
async function payCompany() {
  const fx = await company({ transfer: false });
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await ensureCompanyAccounting(c, { tenantId: fx.tenantId, companyId: fx.co, createdBy: ACTOR });
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  const { rows } = await q(
    `UPDATE cash_bank_accounts SET show_for_transfer = true, account_holder = 'PT Co',
        bank_name = 'Bank Contoh', account_number = '1234567890'
      WHERE company_id = $1 AND kind = 'BANK' RETURNING id`,
    [fx.co],
  );
  fx.bank = rows[0].id;
  fx.userId = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Fin', 'ACTIVE')`,
    [fx.userId, `fin-${fx.userId.slice(0, 8)}@contoh.test`],
  );
  return fx;
}

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 3 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  configurePolicyGate(STRICT_POLICY_GATE);
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

const MANUAL = ['order.createManual@COMPANY'];

/** Channel MANUAL + storefront internal + metode ambil di toko (seperti migration 0020). */
async function manualStorefront(fx) {
  const channel = randomUUID();
  const sf = randomUUID();
  const method = randomUUID();
  await q(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'Order manual', $4)`,
    [channel, fx.tenantId, fx.co, ACTOR],
  );
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
     VALUES ($1, $2, $3, $4, 'Order manual', 'MANUAL_ORDER', $5)`,
    [sf, fx.tenantId, fx.co, channel, ACTOR],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'AMBIL', 'Ambil', 'PICKUP', 'Gudang', $5)`,
    [method, fx.tenantId, fx.co, sf, ACTOR],
  );
  Object.assign(fx, { manualChannel: channel, manualSf: sf, manualMethod: method });
  return fx;
}

async function manualCompany() {
  return manualStorefront(await payCompany());
}

const CUSTOMER = () => ({
  email: `ani-${randomUUID().slice(0, 6)}@contoh.test`,
  fullName: 'Ani Lestari',
  phone: '081234567891',
});

function draftInput(fx, lines, over = {}) {
  return {
    customer: CUSTOMER(),
    shippingMethodId: fx.manualMethod,
    lines,
    idempotencyKey: randomUUID(),
    ...over,
  };
}

async function rejectsCode(fn, code, label) {
  await assert.rejects(fn, (e) => {
    assert.equal(e.code, code, `${label}: ${e.code} ${e.message}`);
    return true;
  });
}

const orderRow = async (id) => (await q(`SELECT * FROM orders WHERE id = $1`, [id])).rows[0];

/** Staf nyata dengan `payment.proof.review` (penerima notifikasi admin). */
async function reviewer(fx) {
  const userId = randomUUID();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Rev', 'ACTIVE')`,
    [userId, `rev-${userId.slice(0, 8)}@contoh.test`],
  );
  await q(
    `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
     VALUES ($1, $2, $3, 'ACTIVE', $3)`,
    [randomUUID(), fx.tenantId, userId],
  );
  await q(
    `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $4)`,
    [randomUUID(), fx.tenantId, fx.co, userId],
  );
  const roleId = randomUUID();
  await q(`INSERT INTO roles (id, tenant_id, key, name, created_by) VALUES ($1, $2, $3, $3, $4)`, [
    roleId,
    fx.tenantId,
    `REV_${roleId.slice(0, 8)}`,
    userId,
  ]);
  await q(
    `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
     VALUES ($1, $2, $3, 'payment.proof.review', 'COMPANY', $4)`,
    [randomUUID(), fx.tenantId, roleId, userId],
  );
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     VALUES ($1, $2, $3, $4, $5, 'COMPANY', $4)`,
    [randomUUID(), fx.tenantId, fx.co, userId, roleId],
  );
  return userId;
}

const JPEG = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]);

/** Order manual PLACED (total 20.000) + id payment. */
async function placedManual(fx) {
  const s = await sku(fx, { price: '10000' });
  const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s, qty: 2 }]));
  await placeManualOrder(staff(fx, MANUAL), {
    orderId: d.orderId,
    expectedTotal: '20000',
    idempotencyKey: randomUUID(),
  });
  const pay = (await q(`SELECT id FROM payments WHERE order_id = $1`, [d.orderId])).rows[0];
  return { orderId: d.orderId, paymentId: pay.id };
}

const staffAs = (fx, userId, permissions = PERMS) => {
  const c = staff(fx, permissions);
  return { ...c, ctx: { ...c.ctx, userId } };
};

const staffUpload = (call, orderId, bytes, key = randomUUID()) =>
  uploadStaffProof(call, { orderId, idempotencyKey: key, readBody: () => Promise.resolve(bytes) });

function receipt(o, proofId, fx, extra = {}) {
  return {
    paymentId: o.paymentId,
    proofId,
    amount: '20000',
    cashBankAccountId: fx.bank,
    transferDate: new Date().toISOString().slice(0, 10),
    senderName: 'Ani Lestari',
    checklist: { amount: true, date: true, account: true, sender: true },
    idempotencyKey: randomUUID(),
    ...extra,
  };
}

describe('S5c order manual (AT-PAY-15)', () => {
  it('draft: storefront internal, tanpa payment/reservasi/token; permission; idempotency', async () => {
    const fx = await payCompany();
    const s = await sku(fx);
    await rejectsCode(
      () =>
        createManualOrder(
          staff(fx, MANUAL),
          draftInput(fx, [{ skuId: s, qty: 1 }], { shippingMethodId: randomUUID() }),
        ),
      'INTEGRATION_NOT_CONFIGURED',
      'tanpa storefront internal',
    );
    await manualStorefront(fx);
    await rejectsCode(
      () => createManualOrder(staff(fx), draftInput(fx, [{ skuId: s, qty: 1 }])),
      'FORBIDDEN',
      'tanpa order.createManual',
    );
    await rejectsCode(
      () =>
        createManualOrder(
          staff(fx, MANUAL),
          draftInput(fx, [
            { skuId: s, qty: 1 },
            { skuId: s, qty: 2 },
          ]),
        ),
      'VALIDATION_FAILED',
      'SKU ganda',
    );
    await rejectsCode(
      () => createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: randomUUID(), qty: 1 }])),
      'VALIDATION_FAILED',
      'SKU tidak dikenal',
    );
    const input = draftInput(fx, [{ skuId: s, qty: 2 }]);
    const d = await createManualOrder(staff(fx, MANUAL), input);
    assert.equal(d.status, 'DRAFT');
    assert.match(d.orderNumber, /^SO-\d{4}-/);
    assert.equal(d.totals.total, '50000.0000');
    // Replay kunci yang sama → hasil sama, tanpa draft kedua.
    assert.deepEqual(await createManualOrder(staff(fx, MANUAL), input), d);
    const o = await orderRow(d.orderId);
    assert.equal(o.status, 'DRAFT');
    assert.equal(o.storefront_id, fx.manualSf);
    assert.equal(o.channel_id, fx.manualChannel);
    assert.equal(o.created_actor_type, 'STAFF');
    assert.equal(o.created_by, fx.userId);
    assert.equal(o.placed_at, null);
    assert.equal(o.payment_deadline_at, null);
    assert.equal(o.access_token_hash, null);
    assert.equal(o.checkout_email_hash, null);
    assert.equal(o.snapshot.customer.fullName, 'Ani Lestari');
    assert.equal((await q(`SELECT 1 FROM payments WHERE order_id = $1`, [d.orderId])).rowCount, 0);
    assert.equal(
      (
        await q(
          `SELECT 1 FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
            WHERE l.order_id = $1`,
          [d.orderId],
        )
      ).rowCount,
      0,
    );
    const ctx = await getManualOrderContext(staff(fx, MANUAL));
    assert.equal(ctx.storefrontId, fx.manualSf);
    assert.deepEqual(
      ctx.shippingMethods.map((m) => m.id),
      [fx.manualMethod],
    );
    assert.deepEqual(
      ctx.drafts.map((x) => x.id),
      [d.orderId],
    );
  });

  it('ubah draft (expectedUpdatedAt), buang, lalu bukan DRAFT → CONFLICT', async () => {
    const fx = await manualCompany();
    const s1 = await sku(fx, { price: '10000' });
    const s2 = await sku(fx, { price: '7000' });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s1, qty: 1 }]));
    const upd = await updateManualOrderDraft(staff(fx, MANUAL), {
      ...draftInput(fx, [
        { skuId: s1, qty: 2 },
        { skuId: s2, qty: 1 },
      ]),
      orderId: d.orderId,
      expectedUpdatedAt: d.updatedAt,
    });
    assert.equal(upd.totals.total, '27000.0000');
    assert.notEqual(upd.updatedAt, d.updatedAt);
    const lines = await q(
      `SELECT sku_id, qty FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [d.orderId],
    );
    assert.deepEqual(
      lines.rows.map((l) => [l.sku_id, Number(l.qty)]),
      [
        [s1, 2],
        [s2, 1],
      ],
    );
    // Versi lama → CONFLICT (dua staf mengedit bersamaan).
    await rejectsCode(
      () =>
        updateManualOrderDraft(staff(fx, MANUAL), {
          ...draftInput(fx, [{ skuId: s1, qty: 5 }]),
          orderId: d.orderId,
          expectedUpdatedAt: d.updatedAt,
        }),
      'CONFLICT',
      'versi lama',
    );
    const disc = await discardManualOrderDraft(staff(fx, MANUAL), {
      orderId: d.orderId,
      idempotencyKey: randomUUID(),
    });
    assert.deepEqual(disc, { orderId: d.orderId, status: 'CANCELLED' });
    const o = await orderRow(d.orderId);
    assert.equal(o.status, 'CANCELLED');
    assert.equal(o.placed_at, null);
    for (const fn of [
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '27000',
          idempotencyKey: randomUUID(),
        }),
      () =>
        discardManualOrderDraft(staff(fx, MANUAL), {
          orderId: d.orderId,
          idempotencyKey: randomUUID(),
        }),
    ]) {
      await rejectsCode(fn, 'CONFLICT', 'bukan DRAFT');
    }
    const h = await q(
      `SELECT from_status, to_status, actor_type FROM order_status_history WHERE order_id = $1`,
      [d.orderId],
    );
    assert.deepEqual(h.rows, [
      { from_status: 'DRAFT', to_status: 'CANCELLED', actor_type: 'STAFF' },
    ]);
  });

  it('tempatkan: track_inventory berubah bersamaan → SKU_CHANGED, tetap DRAFT (DEC-R1A-45)', async () => {
    const fx = await manualCompany();
    const s = await sku(fx, { price: '20000', track: false });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s, qty: 1 }]));
    const place = () =>
      placeManualOrder(staff(fx, MANUAL), {
        orderId: d.orderId,
        expectedTotal: '20000',
        idempotencyKey: randomUUID(),
      });
    const changer = await admin.connect();
    let pending;
    try {
      await changer.query('BEGIN');
      // Order DRAFT tidak menghalangi perubahan.
      await changer.query(`UPDATE skus SET track_inventory = true WHERE id = $1`, [s]);
      const { rows } = await changer.query(`SELECT pg_backend_pid() AS pid`);
      pending = place();
      pending.catch(() => {});
      let blocked = false;
      for (let i = 0; i < 300 && !blocked; i += 1) {
        const w = await q(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`, [
          rows[0].pid,
        ]);
        blocked = w.rowCount > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(blocked, 'order.place menunggu kunci SKU');
      await changer.query('COMMIT');
    } finally {
      await changer.query('ROLLBACK');
      changer.release();
    }
    await assert.rejects(pending, (e) => {
      assert.equal(e.code, 'CONFLICT');
      assert.equal(e.details.reason, 'SKU_CHANGED');
      return true;
    });
    assert.equal((await orderRow(d.orderId)).status, 'DRAFT');
  });

  it('tempatkan: PRICE_CHANGED, reservasi, payment PENDING, order.placed tanpa token', async () => {
    const fx = await manualCompany();
    const s = await sku(fx, { price: '20000' });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s, qty: 3 }]));
    await rejectsCode(
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '1',
          idempotencyKey: randomUUID(),
        }),
      'PRICE_CHANGED',
      'total berbeda',
    );
    assert.equal((await orderRow(d.orderId)).status, 'DRAFT', 'draft tidak berubah');
    const key = randomUUID();
    const placed = await placeManualOrder(staff(fx, MANUAL), {
      orderId: d.orderId,
      expectedTotal: '60000',
      idempotencyKey: key,
    });
    assert.equal(placed.status, 'PLACED');
    assert.equal(placed.instructions.amount, '60000.0000');
    assert.equal(placed.instructions.reference, d.orderNumber);
    assert.equal(placed.instructions.accounts.length, 1);
    // Replay kunci yang sama → hasil sama.
    assert.deepEqual(
      await placeManualOrder(staff(fx, MANUAL), {
        orderId: d.orderId,
        expectedTotal: '60000',
        idempotencyKey: key,
      }),
      placed,
    );
    const o = await orderRow(d.orderId);
    assert.equal(o.status, 'PLACED');
    assert.ok(o.placed_at);
    // Batas waktu = payments.manual_transfer.deadline_hours (24) — bukan min dengan
    // checkout.guest.payment_deadline_hours (6), `10` §7.3 / DEF-R1A-83.
    assert.equal(o.payment_deadline_at.getTime() - o.placed_at.getTime(), 24 * 3600 * 1000);
    assert.equal(o.access_token_hash, null, 'tanpa token akses');
    assert.equal(o.snapshot.source, 'MANUAL');
    assert.equal(o.snapshot.draft, undefined);
    const pay = (
      await q(`SELECT status, amount_due FROM payments WHERE order_id = $1`, [d.orderId])
    ).rows[0];
    assert.equal(pay.status, 'PENDING');
    assert.equal(Number(pay.amount_due), 60000);
    const res = await q(
      `SELECT r.status, r.quantity AS qty FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1`,
      [d.orderId],
    );
    assert.deepEqual(
      res.rows.map((r) => [r.status, Number(r.qty)]),
      [['ACTIVE', 3]],
    );
    const ev = await q(
      `SELECT payload FROM outbox_events WHERE event_type = 'order.placed' AND aggregate_id = $1`,
      [d.orderId],
    );
    assert.equal(ev.rowCount, 1);
    assert.equal(ev.rows[0].payload.payload.source, 'MANUAL');
    await rejectsCode(
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '60000',
          idempotencyKey: randomUUID(),
        }),
      'CONFLICT',
      'sudah PLACED',
    );

    // Email customer: varian tanpa tautan, reply-to pembuat order.
    const out = await handleNotificationEvent(pool, SECRETS.identityKey, ev.rows[0].payload);
    assert.deepEqual(out, { created: 1 });
    const sent = [];
    await runNotificationSendJob(pool, {
      sender: {
        send(m) {
          sent.push(m);
          return Promise.resolve({ kind: 'SENT', messageId: `m-${randomUUID()}` });
        },
      },
      secrets: SECRETS,
      includeOrderLink: true,
    });
    const m = sent.find((x) => x.tags.some((t) => t.value === fx.co));
    assert.ok(m);
    assert.ok(m.text.includes('balas email ini'));
    assert.ok(!m.text.includes('/pesanan/akses/'));
    assert.equal(m.replyTo, `fin-${fx.userId.slice(0, 8)}@contoh.test`);
    assert.equal(m.fromName, 'Co', 'nama company, bukan storefront internal (DEF-R1A-84)');
    assert.ok(!m.text.includes('Order manual'));
  });

  it('stok kurang → INSUFFICIENT_STOCK, draft tetap', async () => {
    const fx = await manualCompany();
    const s = await sku(fx, { price: '5000', stock: 2 });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s, qty: 5 }]));
    await rejectsCode(
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '25000',
          idempotencyKey: randomUUID(),
        }),
      'INSUFFICIENT_STOCK',
      'stok kurang',
    );
    const o = await orderRow(d.orderId);
    assert.equal(o.status, 'DRAFT');
    assert.equal((await q(`SELECT 1 FROM payments WHERE order_id = $1`, [d.orderId])).rowCount, 0);
    const lines = await q(`SELECT sku_id, qty FROM order_lines WHERE order_id = $1`, [d.orderId]);
    assert.deepEqual(
      lines.rows.map((l) => [l.sku_id, Number(l.qty)]),
      [[s, 5]],
    );
    assert.equal(
      (
        await q(
          `SELECT 1 FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
            WHERE l.order_id = $1`,
          [d.orderId],
        )
      ).rowCount,
      0,
    );
  });

  it('tenant, alasan CONFLICT, idempotency, gerbang tempatkan, audit, nama disamarkan', async () => {
    const fx = await manualCompany();
    const other = await manualCompany();
    const s = await sku(fx, { price: '10000' });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: s, qty: 1 }]));
    // Order company lain → NOT_FOUND.
    for (const fn of [
      () =>
        updateManualOrderDraft(staff(other, MANUAL), {
          ...draftInput(other, [{ skuId: s, qty: 1 }]),
          orderId: d.orderId,
          expectedUpdatedAt: d.updatedAt,
        }),
      () =>
        placeManualOrder(staff(other, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '10000',
          idempotencyKey: randomUUID(),
        }),
      () =>
        discardManualOrderDraft(staff(other, MANUAL), {
          orderId: d.orderId,
          idempotencyKey: randomUUID(),
        }),
    ]) {
      await rejectsCode(fn, 'NOT_FOUND', 'company lain');
    }
    // Kunci sama, isi berbeda → konflik idempotency.
    const ukey = randomUUID();
    const u1 = await updateManualOrderDraft(staff(fx, MANUAL), {
      ...draftInput(fx, [{ skuId: s, qty: 2 }]),
      orderId: d.orderId,
      expectedUpdatedAt: d.updatedAt,
      idempotencyKey: ukey,
    });
    await assert.rejects(
      () =>
        updateManualOrderDraft(staff(fx, MANUAL), {
          ...draftInput(fx, [{ skuId: s, qty: 3 }]),
          orderId: d.orderId,
          expectedUpdatedAt: u1.updatedAt,
          idempotencyKey: ukey,
        }),
      (e) => e.code !== undefined && e.code !== 'INTERNAL_ERROR',
    );
    // place dengan versi draft lama → CONFLICT STALE_DRAFT.
    await assert.rejects(
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '20000',
          expectedUpdatedAt: d.updatedAt,
          idempotencyKey: randomUUID(),
        }),
      (e) => e.code === 'CONFLICT' && e.details?.reason === 'STALE_DRAFT',
    );
    // Nama customer draft disamarkan tanpa customer.read company-wide.
    const masked = await getManualOrderContext(staff(fx, MANUAL));
    assert.equal(masked.drafts[0].customerName, 'Ani L.');
    const full = await getManualOrderContext(staff(fx, [...MANUAL, 'customer.read@COMPANY']));
    assert.equal(full.drafts[0].customerName, 'Ani Lestari');
    // Tanpa rekening transfer → INTEGRATION_NOT_CONFIGURED; draft tetap.
    await q(`UPDATE cash_bank_accounts SET show_for_transfer = false WHERE id = $1`, [fx.bank]);
    await rejectsCode(
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '20000',
          idempotencyKey: randomUUID(),
        }),
      'INTEGRATION_NOT_CONFIGURED',
      'tanpa rekening',
    );
    await q(`UPDATE cash_bank_accounts SET show_for_transfer = true WHERE id = $1`, [fx.bank]);
    const placed = await placeManualOrder(staff(fx, MANUAL), {
      orderId: d.orderId,
      expectedTotal: '20000',
      expectedUpdatedAt: u1.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(placed.status, 'PLACED');
    // Bukan DRAFT → CONFLICT ORDER_NOT_DRAFT.
    await assert.rejects(
      () =>
        updateManualOrderDraft(staff(fx, MANUAL), {
          ...draftInput(fx, [{ skuId: s, qty: 1 }]),
          orderId: d.orderId,
          expectedUpdatedAt: u1.updatedAt,
        }),
      (e) => e.code === 'CONFLICT' && e.details?.reason === 'ORDER_NOT_DRAFT',
    );
    // Audit: tiga aksi, tanpa PII customer.
    const audit = await q(
      `SELECT action, before_snapshot, after_snapshot FROM audit_logs WHERE resource_id = $1
        ORDER BY created_at`,
      [d.orderId],
    );
    assert.deepEqual(
      audit.rows.map((r) => r.action),
      ['order.manual.created', 'order.manual.updated', 'order.manual.placed'],
    );
    const dump = JSON.stringify(audit.rows);
    assert.ok(!dump.includes('Ani') && !dump.includes('@contoh.test') && !dump.includes('0812'));
  });

  it('total 0 → VALIDATION_FAILED; template order manual', async () => {
    const fx = await manualCompany();
    const free = await sku(fx, { price: '0' });
    const d = await createManualOrder(staff(fx, MANUAL), draftInput(fx, [{ skuId: free, qty: 1 }]));
    await rejectsCode(
      () =>
        placeManualOrder(staff(fx, MANUAL), {
          orderId: d.orderId,
          expectedTotal: '0',
          idempotencyKey: randomUUID(),
        }),
      'VALIDATION_FAILED',
      'total 0',
    );
    const base = {
      storefrontName: 'Co',
      orderNumber: 'SO-2026-000001',
      customerName: 'Ani',
      totalAmount: '10000',
      amountDue: '10000',
      deadlineAt: new Date('2026-12-24T10:00:00Z'),
      transferAccounts: [],
      orderLink: null,
      manualOrder: true,
    };
    for (const key of ['order_placed', 'payment_reminder', 'order_expired']) {
      const reply = renderNotification(key, { ...base, manualCanReply: true });
      assert.ok(reply.text.includes('balas email ini'), key);
      assert.ok(!reply.text.includes('halaman pesanan'), key);
      const noReply = renderNotification(key, { ...base, manualCanReply: false });
      assert.ok(!noReply.text.includes('balas email ini'), key);
      assert.ok(noReply.text.includes('kontak toko'), key);
    }
  });

  it('unggah bukti oleh staf: permission, tenant, isi, idempotency, notifikasi', async () => {
    const fx = await manualCompany();
    const other = await manualCompany();
    const r1 = await reviewer(fx);
    const r2 = await reviewer(fx);
    const o = await placedManual(fx);
    await rejectsCode(
      () => staffUpload(staffAs(fx, r1, MANUAL), o.orderId, JPEG()),
      'FORBIDDEN',
      'tanpa payment.proof.review',
    );
    await rejectsCode(
      () => staffUpload(staffAs(other, r1), o.orderId, JPEG()),
      'NOT_FOUND',
      'order company lain',
    );
    // ADR-0048: batas per pengguna dihitung sebelum order dicari, dengan user id konteks.
    const seen = [];
    await assert.rejects(
      () =>
        uploadStaffProof(staffAs(fx, r1), {
          orderId: randomUUID(),
          idempotencyKey: randomUUID(),
          beforeLookup: (u) => {
            seen.push(u);
            throw new Error('RATE_LIMITED');
          },
          readBody: () => Promise.reject(new Error('body tidak boleh dibaca')),
        }),
      /RATE_LIMITED/,
    );
    assert.deepEqual(seen, [r1]);
    // Tanpa permission: ditolak sebelum hitungan batas laju.
    const unseen = [];
    await rejectsCode(
      () =>
        uploadStaffProof(staffAs(fx, r1, MANUAL), {
          orderId: o.orderId,
          idempotencyKey: randomUUID(),
          beforeLookup: (u) => unseen.push(u),
          readBody: () => Promise.resolve(JPEG()),
        }),
      'FORBIDDEN',
      'tanpa permission tidak dihitung',
    );
    assert.deepEqual(unseen, []);
    await rejectsCode(
      () => staffUpload(staffAs(fx, r1), o.orderId, Buffer.from('bukan gambar')),
      'VALIDATION_FAILED',
      'tipe file',
    );
    const bytes = JPEG();
    const key = randomUUID();
    const up = await staffUpload(staffAs(fx, r1), o.orderId, bytes, key);
    assert.equal(up.paymentStatus, 'UNDER_REVIEW');
    assert.deepEqual(await staffUpload(staffAs(fx, r1), o.orderId, bytes, key), up, 'replay');
    await rejectsCode(
      () => staffUpload(staffAs(fx, r1), o.orderId, JPEG(), key),
      'IDEMPOTENCY_CONFLICT',
      'kunci sama, file beda',
    );
    const row = (
      await q(`SELECT uploaded_by, uploaded_by_user_id FROM payment_proofs WHERE id = $1`, [
        up.proofId,
      ])
    ).rows[0];
    assert.deepEqual(row, { uploaded_by: 'USER', uploaded_by_user_id: r1 });
    const pev = await q(
      `SELECT actor_type, actor_id FROM payment_events
        WHERE payment_id = $1 AND event_type = 'PROOF_SUBMITTED'`,
      [o.paymentId],
    );
    assert.deepEqual(pev.rows, [{ actor_type: 'USER', actor_id: r1 }]);
    const ev = await q(
      `SELECT payload FROM outbox_events WHERE event_type = 'payment.proof_uploaded'
          AND aggregate_id = $1`,
      [o.paymentId],
    );
    assert.equal(ev.rowCount, 1);
    assert.equal(ev.rows[0].payload.payload.uploadedByUserId, r1);
    assert.deepEqual(ev.rows[0].payload.actor, { type: 'USER', id: r1 });
    await handleNotificationEvent(pool, SECRETS.identityKey, ev.rows[0].payload);
    const del = await q(
      `SELECT template_key, recipient_type, recipient_id FROM notification_deliveries
        WHERE event_id = $1 ORDER BY template_key`,
      [ev.rows[0].payload.event_id],
    );
    const admins = del.rows
      .filter((d) => d.template_key === 'payment_proof_new')
      .map((d) => d.recipient_id);
    assert.ok(admins.includes(r2), 'reviewer lain diberi tahu');
    assert.ok(!admins.includes(r1), 'pengunggah tidak diberi tahu (§7.3)');
    assert.ok(
      del.rows.some(
        (d) => d.template_key === 'payment_proof_received' && d.recipient_type === 'CUSTOMER',
      ),
      'customer tetap menerima payment_proof_received',
    );
    // Draft (belum ada payment) → NOT_FOUND.
    const s = await sku(fx, { price: '10000' });
    const draft = await createManualOrder(
      staff(fx, MANUAL),
      draftInput(fx, [{ skuId: s, qty: 1 }]),
    );
    await rejectsCode(
      () => staffUpload(staffAs(fx, r1), draft.orderId, JPEG()),
      'NOT_FOUND',
      'draft tanpa payment',
    );
  });

  it('DEC-R1A-36: receipt atas bukti unggahan sendiri wajib alasan + audit', async () => {
    const fx = await manualCompany();
    const r1 = await reviewer(fx);
    const r2 = await reviewer(fx);
    const o = await placedManual(fx);
    const up = await staffUpload(staffAs(fx, r1), o.orderId, JPEG());
    const detail = await getPayment(staffAs(fx, r1), { paymentId: o.paymentId });
    assert.equal(detail.proofs[0].uploadedByCaller, true);
    assert.equal(
      (await getPayment(staffAs(fx, r2), { paymentId: o.paymentId })).proofs[0].uploadedByCaller,
      false,
    );
    await assert.rejects(
      () => recordReceipt(staffAs(fx, r1), receipt(o, up.proofId, fx)),
      (e) =>
        e.code === 'VALIDATION_FAILED' &&
        e.details?.fieldErrors?.selfVerificationReason !== undefined,
    );
    await rejectsCode(
      () =>
        recordReceipt(
          staffAs(fx, r1),
          receipt(o, up.proofId, fx, { selfVerificationReason: 'pendek' }),
        ),
      'VALIDATION_FAILED',
      'alasan < 10',
    );
    const reason = 'Customer kirim bukti via WhatsApp, mutasi BCA sudah dicek';
    const res = await recordReceipt(
      staffAs(fx, r1),
      receipt(o, up.proofId, fx, { selfVerificationReason: reason }),
    );
    assert.equal(res.paymentStatus, 'PAID');
    const proof = (
      await q(`SELECT status, self_verification_reason FROM payment_proofs WHERE id = $1`, [
        up.proofId,
      ])
    ).rows[0];
    assert.deepEqual(proof, { status: 'ACCEPTED', self_verification_reason: reason });
    const audit = (
      await q(`SELECT after_snapshot FROM audit_logs WHERE action = $1 AND resource_id = $2`, [
        'payment.receipt.self_verified',
        up.proofId,
      ])
    ).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].after_snapshot.reasonLength, reason.length);
    assert.ok(!JSON.stringify(audit[0]).includes('WhatsApp'), 'isi alasan tidak diaudit');

    // Pengguna lain mencatat receipt atas bukti staf: tanpa alasan.
    const o2 = await placedManual(fx);
    const up2 = await staffUpload(staffAs(fx, r1), o2.orderId, JPEG());
    const res2 = await recordReceipt(staffAs(fx, r2), receipt(o2, up2.proofId, fx));
    assert.equal(res2.paymentStatus, 'PAID');
    assert.equal(
      (await q(`SELECT self_verification_reason FROM payment_proofs WHERE id = $1`, [up2.proofId]))
        .rows[0].self_verification_reason,
      null,
    );
  });
});
