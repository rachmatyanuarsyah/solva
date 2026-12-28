/**
 * R1a S5a — bukti transfer, review, receipt + P-01 (kontrak docs/contracts/r1a/10-kontrak-pembayaran.md
 * §3–§5, §9).
 *
 *   AT-PAY-01      Unggah bukti: 404 seragam tanpa membaca body; tipe dari magic bytes; kunci +
 *                  hash dari server; PENDING → UNDER_REVIEW; satu SUBMITTED; replay tanpa object
 *                  baru; transaksi gagal → object dihapus.
 *   AT-PAY-02 [K]  Receipt lunas: P-01 seimbang (bank = deposit + ongkir), PAID, order CONFIRMED,
 *                  expires_at reservasi kosong, outbox, audit.
 *   AT-PAY-03      Receipt parsial → PENDING + partially_received; pelunasan; porsi ongkir total =
 *                  ongkir.
 *   AT-PAY-04      Kelebihan bayar → refund REQUESTED sebesar kelebihan, masuk CUSTOMER_DEPOSIT.
 *   AT-PAY-05      Duplikat dua arah → DUPLICATE_PROOF dengan nomor order lain; alasan → audit.
 *   AT-PAY-06      Tolak bukti → PENDING + alasan di order.view; idempotensi; permission.
 *   AT-PAY-08      Job SLA: satu event per periode review; antrean menandai SLA.
 *   AT-PAY-09      Signed GET 5 menit + audit; antrean/detail tanpa permission → FORBIDDEN.
 *   S5a-R          (tambahan review #147/#149, bukan ID kontrak) Tagihan dibulatkan ke atas ke
 *                  rupiah penuh (DEC-R1A-33); porsi ongkir tidak melebihi alokasi; nama
 *                  pengirim disamarkan tanpa customer.read; order.get memuat ringkasan
 *                  bukti/receipt; job SLA paralel tetap sekali.
 *
 * S5b (kontrak §6):
 *   AT-PAY-10      Expiry tepat sekali (job paralel), reservasi dilepas, order tanpa line
 *                  tracked, UNDER_REVIEW tidak di-expire, tolak setelah batas waktu → expire job
 *                  berikutnya.
 *   AT-PAY-11      Late payment: dalam jendela + stok ada → CONFIRMED LATE_PAYMENT; stok kurang →
 *                  refund penuh, payment tertutup; luar jendela → refund; jendela tutup dengan
 *                  bukti SUBMITTED → bukti ditolak sistem, refund sekali.
 *   AT-PAY-12      Batal: PLACED tanpa/dengan penerimaan, CONFIRMED (payment tetap PAID), sisa
 *                  refund saja; EXPIRED → ORDER_NOT_CANCELLABLE; permission.
 *   AT-PAY-13      Alert rasio expired: ambang, minimum, sekali per 24 jam.
 *
 * Data sintetis. Prasyarat: migration 0001…0018, role app_rw.
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  allocateReceipt,
  ceilRupiah,
  getOrder,
  STRICT_POLICY_GATE,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  getPayment,
  placeGuestOrder,
  proofViewUrl,
  recordReceipt,
  rejectProof,
  reviewQueue,
  runReviewSlaJob,
  revokeOrderAccessToken,
  runPaymentExpiryJob,
  runExpiredRatioJob,
  expiredRatioDecision,
  cancelGuestOrder,
  cancelOrder,
  uuidv5,
  seedRegistry,
  setCartLine,
  uploadGuestProof,
  viewGuestOrder,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ACTOR = randomUUID();
const SECRETS = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
let admin;
let pool;
let ipSeq = 0;

async function q(sql, params) {
  return admin.query(sql, params);
}

async function rejectsCode(promise, code, message) {
  let caught;
  await assert.rejects(promise, (err) => {
    caught = err;
    assert.equal(
      err.code,
      code,
      `${message}: ${code} diharapkan, dapat ${err.code} (${err.message})`,
    );
    return true;
  });
  return caught;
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

const sfCall = (site) => ({ pool, site, correlationId: randomUUID() });

function coCall(site, { ip, captcha } = {}) {
  ipSeq += 1;
  return {
    ...sfCall(site),
    secrets: SECRETS,
    clientIp: ip ?? `10.9.${String(Math.floor(ipSeq / 250))}.${String((ipSeq % 250) + 1)}`,
    ...(captcha === undefined ? {} : { captcha }),
  };
}

async function cartWith(fx, lines) {
  let token;
  for (const [skuId, qty] of lines) {
    ({ cartToken: token } = await setCartLine(sfCall(fx.site), {
      ...(token === undefined ? {} : { cartToken: token }),
      skuId,
      qty,
    }));
  }
  return token;
}

/** Input checkout lengkap dengan `expected` dihitung dari harga yang diberikan. */
function checkoutInput(cartToken, lines, over = {}) {
  const shippingAmount = over.shippingAmount ?? '0';
  const total =
    over.total ??
    String(lines.reduce((a, l) => a + Number(l.unitPrice) * l.qty, 0) + Number(shippingAmount));
  return {
    cartToken,
    idempotencyKey: randomUUID(),
    customer: {
      email: `budi-${randomUUID().slice(0, 6)}@contoh.test`,
      fullName: 'Budi Santoso',
      phone: '081234567890',
    },
    shippingMethodId: over.shippingMethodId,
    deviceId: randomUUID(),
    expected: {
      lines: lines.map((l) => ({ skuId: l.skuId, unitPrice: l.unitPrice })),
      shippingAmount,
      total,
    },
    ...over.extra,
  };
}

const ADDRESS = {
  recipientName: 'Budi Santoso',
  phone: '081234567890',
  line1: 'Jl. Melati 5',
  district: 'Coblong',
  city: 'Bandung',
  province: 'Jawa Barat',
  postalCode: '40132',
};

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

async function order(fx, { flat = false, price = '25000', qty = 1, track = true } = {}) {
  const s = await sku(fx, { price, track });
  const token = await cartWith(fx, [[s, qty]]);
  const res = await placeGuestOrder(
    coCall(fx.site),
    checkoutInput(token, [{ skuId: s, unitPrice: price, qty }], {
      shippingMethodId: flat ? fx.flat : fx.pickup,
      ...(flat ? { shippingAmount: '15000', extra: { address: ADDRESS } } : {}),
    }),
  );
  const p = (await q(`SELECT id FROM payments WHERE order_id = $1`, [res.orderId])).rows[0].id;
  return { ...res, paymentId: p, skuId: s };
}

const jpeg = (seed = randomBytes(64)) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), seed]);

async function upload(fx, token, bytes, { key = randomUUID(), onBody } = {}) {
  return uploadGuestProof(
    { pool, site: fx.site, correlationId: randomUUID(), store },
    {
      orderToken: token,
      idempotencyKey: key,
      readBody: async () => {
        onBody?.();
        return bytes;
      },
    },
  );
}

function receiptInput(o, proofId, fx, over = {}) {
  return {
    paymentId: o.paymentId,
    proofId,
    amount: over.amount ?? '25000',
    cashBankAccountId: fx.bank,
    transferDate: new Date().toISOString().slice(0, 10),
    senderName: 'Budi Santoso',
    checklist: { amount: true, date: true, account: true, sender: true },
    idempotencyKey: randomUUID(),
    ...over.extra,
  };
}

async function journalLines(journalId) {
  return (
    await q(
      `SELECT posting_purpose_line AS purpose, debit::text, credit::text, cash_bank_account_id
         FROM journal_lines WHERE journal_entry_id = $1 ORDER BY line_no`,
      [journalId],
    )
  ).rows;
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

describe('S5a bukti transfer dan receipt', () => {
  it('AT-PAY-01: unggah bukti — 404 tanpa body, magic bytes, kunci server, satu SUBMITTED, replay', async () => {
    const fx = await payCompany();
    const o = await order(fx);
    let bodyRead = false;
    await rejectsCode(
      upload(fx, 'x'.repeat(43), jpeg(), { onBody: () => (bodyRead = true) }),
      'NOT_FOUND',
      'token salah',
    );
    assert.equal(bodyRead, false, 'body tidak dibaca untuk token salah');
    const before = store.objects.size;
    const bad = await rejectsCode(
      upload(fx, o.orderToken, Buffer.from('GIF89a-bukan-bukti')),
      'VALIDATION_FAILED',
      'GIF',
    );
    assert.equal(bad.details.reason, 'FILE_TYPE');
    assert.equal(store.objects.size, before, 'tipe salah tidak disimpan');

    const key = randomUUID();
    const bytes = jpeg();
    const r = await upload(fx, o.orderToken, bytes, { key });
    assert.equal(r.paymentStatus, 'UNDER_REVIEW');
    const row = (
      await q(
        `SELECT object_key, sha256, content_type, size_bytes FROM payment_proofs WHERE id = $1`,
        [r.proofId],
      )
    ).rows[0];
    assert.equal(row.object_key, `proofs/${fx.tenantId}/${fx.co}/${o.paymentId}/${r.proofId}`);
    assert.equal(row.content_type, 'image/jpeg');
    assert.equal(row.size_bytes, bytes.length);
    assert.ok(store.objects.has(row.object_key));
    const pay = (
      await q(`SELECT status, under_review_since FROM payments WHERE id = $1`, [o.paymentId])
    ).rows[0];
    assert.equal(pay.status, 'UNDER_REVIEW');
    assert.ok(pay.under_review_since);

    // Replay: file sama → hasil sama tanpa object baru (hash permintaan dicocokkan).
    const count = store.objects.size;
    const again = await upload(fx, o.orderToken, bytes, { key });
    assert.deepEqual(again, r);
    assert.equal(store.objects.size, count);
    // Kunci sama, file beda → IDEMPOTENCY_CONFLICT, bukan hasil asal.
    await rejectsCode(
      upload(fx, o.orderToken, Buffer.concat([jpeg(), Buffer.from('beda')]), { key }),
      'IDEMPOTENCY_CONFLICT',
      'file beda',
    );
    assert.equal(store.objects.size, count);
    // Kunci sama untuk order lain → bukan replay order pertama (operasi per order).
    const fy = await payCompany();
    const o2 = await order(fy);
    const r2 = await upload(fy, o2.orderToken, bytes, { key });
    assert.notEqual(r2.proofId, r.proofId);
    assert.equal(r2.paymentStatus, 'UNDER_REVIEW');

    // Bukti kedua selama review → PROOF_PENDING_REVIEW, sebelum body dibaca.
    let secondRead = false;
    const second = await rejectsCode(
      upload(fx, o.orderToken, jpeg(), { onBody: () => (secondRead = true) }),
      'VALIDATION_FAILED',
      'kedua',
    );
    assert.equal(second.details.reason, 'PROOF_PENDING_REVIEW');
    assert.equal(secondRead, false);

    // Token company lain (storefront lain) → 404.
    const other = await payCompany();
    await rejectsCode(upload(other, o.orderToken, jpeg()), 'NOT_FOUND', 'storefront lain');

    const view = await viewGuestOrder(
      { pool, site: fx.site, correlationId: randomUUID() },
      {
        orderToken: o.orderToken,
      },
    );
    assert.equal(view.payment.status, 'UNDER_REVIEW');
    assert.equal(view.payment.canUploadProof, false);
    assert.equal(view.payment.proofs.length, 1);
  });

  it('AT-PAY-02 [K]: receipt lunas — P-01, PAID, CONFIRMED, reservasi, outbox, audit', async () => {
    const fx = await payCompany();
    const o = await order(fx, { flat: true });
    const up = await upload(fx, o.orderToken, jpeg());
    const res = await recordReceipt(
      staff(fx),
      receiptInput(o, up.proofId, fx, { amount: '40000' }),
    );
    assert.equal(res.paymentStatus, 'PAID');
    assert.equal(res.orderStatus, 'CONFIRMED');
    assert.equal(res.amountReceived, '40000.0000');
    assert.equal(res.refundId, null);
    const lines = await journalLines(res.journalEntryId);
    const by = Object.fromEntries(lines.map((l) => [l.purpose, l]));
    assert.equal(by.BANK.debit, '40000.0000');
    assert.equal(by.BANK.cash_bank_account_id, fx.bank);
    assert.equal(by.CUSTOMER_DEPOSIT.credit, '25000.0000');
    assert.equal(by.SHIPPING_PASS_THROUGH.credit, '15000.0000');
    const je = (
      await q(`SELECT source_type, source_id, posting_purpose FROM journal_entries WHERE id = $1`, [
        res.journalEntryId,
      ])
    ).rows[0];
    assert.deepEqual(je, {
      source_type: 'PAYMENT_RECEIPT',
      source_id: res.receiptId,
      posting_purpose: 'P-01',
    });
    const ord = (await q(`SELECT status FROM orders WHERE id = $1`, [o.orderId])).rows[0];
    assert.equal(ord.status, 'CONFIRMED');
    const hist = (
      await q(
        `SELECT from_status, to_status, reason, actor_type FROM order_status_history
          WHERE order_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [o.orderId],
      )
    ).rows[0];
    assert.deepEqual(hist, {
      from_status: 'PLACED',
      to_status: 'CONFIRMED',
      reason: 'PAYMENT_CONFIRMED',
      actor_type: 'STAFF',
    });
    const resv = (
      await q(
        `SELECT r.expires_at FROM inventory_reservations r JOIN order_lines l ON l.id = r.source_id
          WHERE l.order_id = $1`,
        [o.orderId],
      )
    ).rows;
    assert.ok(resv.length > 0 && resv.every((r) => r.expires_at === null), 'expires_at kosong');
    const events = (
      await q(
        `SELECT event_type AS event_name FROM outbox_events WHERE company_id = $1 AND aggregate_id = ANY($2::uuid[])`,
        [fx.co, [o.paymentId, o.orderId]],
      )
    ).rows.map((r) => r.event_name);
    for (const e of [
      'payment.proof_uploaded',
      'payment.receipt_recorded',
      'payment.paid',
      'order.confirmed',
    ]) {
      assert.ok(events.includes(e), e);
    }
    const audit = (
      await q(`SELECT action, actor_id FROM audit_logs WHERE resource_id = $1`, [o.paymentId])
    ).rows;
    assert.deepEqual(audit, [{ action: 'payment.receipt.recorded', actor_id: fx.userId }]);
    const proof = (
      await q(`SELECT status, reviewed_by_user_id FROM payment_proofs WHERE id = $1`, [up.proofId])
    ).rows[0];
    assert.deepEqual(proof, { status: 'ACCEPTED', reviewed_by_user_id: fx.userId });

    // Receipt kedua untuk bukti yang sama → sudah direview.
    await rejectsCode(
      recordReceipt(staff(fx), receiptInput(o, up.proofId, fx, { amount: '40000' })),
      'INVALID_STATE_TRANSITION',
      'receipt kedua',
    );
  });

  it('AT-PAY-03/04: parsial, pelunasan, alokasi ongkir, kelebihan bayar', async () => {
    const fx = await payCompany();
    const o = await order(fx, { flat: true });
    const p1 = await upload(fx, o.orderToken, jpeg());
    const r1 = await recordReceipt(staff(fx), receiptInput(o, p1.proofId, fx, { amount: '10000' }));
    assert.equal(r1.paymentStatus, 'PENDING');
    assert.equal(r1.orderStatus, 'PLACED');
    const pay = (
      await q(`SELECT partially_received, amount_received::text FROM payments WHERE id = $1`, [
        o.paymentId,
      ])
    ).rows[0];
    assert.deepEqual(pay, { partially_received: true, amount_received: '10000.0000' });
    const l1 = Object.fromEntries(
      (await journalLines(r1.journalEntryId)).map((l) => [l.purpose, l]),
    );
    assert.equal(l1.SHIPPING_PASS_THROUGH.credit, '3750.0000'); // floor(10000 × 15000 / 40000)
    assert.equal(l1.CUSTOMER_DEPOSIT.credit, '6250.0000');

    const view = await viewGuestOrder(
      { pool, site: fx.site, correlationId: randomUUID() },
      {
        orderToken: o.orderToken,
      },
    );
    assert.equal(view.payment.canUploadProof, true);
    assert.equal(view.payment.partiallyReceived, true);

    // Pelunasan + kelebihan 5000.
    const p2 = await upload(fx, o.orderToken, jpeg());
    const r2 = await recordReceipt(staff(fx), receiptInput(o, p2.proofId, fx, { amount: '35000' }));
    assert.equal(r2.paymentStatus, 'PAID');
    assert.ok(r2.refundId);
    const l2 = Object.fromEntries(
      (await journalLines(r2.journalEntryId)).map((l) => [l.purpose, l]),
    );
    assert.equal(l2.SHIPPING_PASS_THROUGH.credit, '11250.0000'); // sisa ongkir
    assert.equal(l2.CUSTOMER_DEPOSIT.credit, '23750.0000'); // 18750 barang + 5000 kelebihan
    assert.equal(l2.BANK.debit, '35000.0000');
    const refund = (
      await q(`SELECT amount::text, reason, status, source_receipt_id FROM refunds WHERE id = $1`, [
        r2.refundId,
      ])
    ).rows[0];
    assert.deepEqual(refund, {
      amount: '5000.0000',
      reason: 'OVERPAYMENT',
      status: 'REQUESTED',
      source_receipt_id: r2.receiptId,
    });
  });

  it('AT-PAY-05: duplikat dua arah dan alasan override', async () => {
    const fx = await payCompany();
    const a = await order(fx);
    const b = await order(fx);
    const same = jpeg(Buffer.from('bukti-sama'));
    const pa = await upload(fx, a.orderToken, same);
    await upload(fx, b.orderToken, same);
    // A diunggah lebih dulu tetap terdeteksi saat receipt.
    const err = await rejectsCode(
      recordReceipt(staff(fx), receiptInput(a, pa.proofId, fx)),
      'VALIDATION_FAILED',
      'duplikat tanpa alasan',
    );
    assert.equal(err.details.reason, 'DUPLICATE_PROOF');
    assert.deepEqual(err.details.orderNumbers, [b.orderNumber]);
    const ok = await recordReceipt(
      staff(fx),
      receiptInput(a, pa.proofId, fx, {
        extra: { duplicateOverrideReason: 'Mutasi rekening dicek manual: dua transfer' },
      }),
    );
    assert.equal(ok.paymentStatus, 'PAID');
    const audit = (
      await q(`SELECT action, flags FROM audit_logs WHERE resource_id = $1`, [pa.proofId])
    ).rows;
    assert.deepEqual(audit, [
      { action: 'payment.proof.duplicate_override', flags: ['DUPLICATE_PROOF'] },
    ]);
  });

  it('AT-PAY-06/09: tolak, idempotensi, permission, signed GET + audit', async () => {
    const fx = await payCompany();
    const o = await order(fx);
    const up = await upload(fx, o.orderToken, jpeg());
    await rejectsCode(reviewQueue(staff(fx, []), {}), 'FORBIDDEN', 'antrean tanpa hak');
    await rejectsCode(
      recordReceipt(staff(fx, ['payment.read@COMPANY']), receiptInput(o, up.proofId, fx)),
      'FORBIDDEN',
      'receipt tanpa hak',
    );
    const queue = await reviewQueue(staff(fx), { storefrontId: fx.sf });
    assert.equal(queue.items.length, 1);
    assert.equal(queue.items[0].orderNumber, o.orderNumber);
    assert.equal(queue.items[0].slaBreached, false);

    const view = await proofViewUrl(staff(fx), { proofId: up.proofId });
    assert.match(view.url, /ttl=300/);
    assert.equal(view.contentType, 'image/jpeg');
    const viewed = (
      await q(
        `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'payment.proof.viewed' AND resource_id = $1`,
        [up.proofId],
      )
    ).rows[0].n;
    assert.equal(viewed, 1);

    const key = randomUUID();
    const rej = await rejectProof(staff(fx), {
      proofId: up.proofId,
      reason: 'Foto buram',
      idempotencyKey: key,
    });
    assert.deepEqual(rej, { proofId: up.proofId, paymentStatus: 'PENDING' });
    const replay = await rejectProof(staff(fx), {
      proofId: up.proofId,
      reason: 'Foto buram',
      idempotencyKey: key,
    });
    assert.deepEqual(replay, rej);
    const v = await viewGuestOrder(
      { pool, site: fx.site, correlationId: randomUUID() },
      {
        orderToken: o.orderToken,
      },
    );
    assert.equal(v.payment.status, 'PENDING');
    assert.equal(v.payment.canUploadProof, true);
    assert.deepEqual(
      v.payment.proofs.map((x) => [x.status, x.rejectReason]),
      [['REJECTED', 'Foto buram']],
    );
    const detail = await getPayment(staff(fx), { paymentId: o.paymentId });
    assert.deepEqual(
      detail.events.map((e) => e.eventType),
      ['PROOF_SUBMITTED', 'PROOF_REJECTED'],
    );
    await rejectsCode(
      getPayment(staff(fx, ['payment.proof.review@COMPANY']), { paymentId: o.paymentId }),
      'FORBIDDEN',
      'detail tanpa payment.read',
    );
  });

  it('10 §4.2: token order yang dicabut tidak berlaku lagi, dan diaudit tanpa teks alasan', async () => {
    const fx = await payCompany();
    const o = await order(fx);
    const revoke = (permissions) =>
      revokeOrderAccessToken(staff(fx, permissions), {
        orderId: o.orderId,
        reason: 'Tautan tersebar',
        idempotencyKey: randomUUID(),
      });
    await rejectsCode(revoke(['order.read@COMPANY']), 'FORBIDDEN', 'tanpa order.manage');
    assert.deepEqual(await revoke(['order.manage@COMPANY']), { orderId: o.orderId, revoked: true });
    await rejectsCode(upload(fx, o.orderToken, jpeg()), 'NOT_FOUND', 'token lama');
    const { rows } = await q(
      `SELECT before_snapshot AS b, after_snapshot AS a FROM audit_logs
        WHERE resource_id = $1 AND action = 'order.access_token_revoked'`,
      [o.orderId],
    );
    assert.deepEqual(rows, [{ b: { hasToken: true }, a: { hasToken: false, reasonLength: 15 } }]);
  });

  it('AT-PAY-08: job SLA sekali per periode review', async () => {
    const fx = await payCompany();
    const o = await order(fx);
    await upload(fx, o.orderToken, jpeg());
    // Mundurkan waktu review (trigger dimatikan hanya di sesi ini).
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(
        `UPDATE payments SET under_review_since = now() - interval '13 hours' WHERE id = $1`,
        [o.paymentId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    const r1 = await runReviewSlaJob(pool);
    assert.equal(r1.failures, 0);
    const r2 = await runReviewSlaJob(pool);
    assert.equal(r2.failures, 0);
    const n = (
      await q(
        `SELECT count(*)::int AS n FROM payment_events
          WHERE payment_id = $1 AND event_type = 'REVIEW_SLA_BREACHED'`,
        [o.paymentId],
      )
    ).rows[0].n;
    assert.equal(n, 1, 'tepat sekali');
    const out = (
      await q(
        `SELECT count(*)::int AS n FROM outbox_events
          WHERE aggregate_id = $1 AND event_type = 'payment.review_sla_breached'`,
        [o.paymentId],
      )
    ).rows[0].n;
    assert.equal(out, 1);
    const queue = await reviewQueue(staff(fx), {});
    assert.equal(queue.items.find((i) => i.paymentId === o.paymentId)?.slaBreached, true);
  });

  it('S5a-R: pembulatan tagihan, batas alokasi, penyamaran, ringkasan order.get, SLA paralel', async () => {
    assert.equal(ceilRupiah('25000.0000'), '25000.0000');
    assert.equal(ceilRupiah('25000.5000'), '25001.0000');
    assert.equal(ceilRupiah('25000.0001'), '25001.0000');
    const R = 10000n;
    // Ongkir lebih besar dari sisa yang dialokasikan → porsi ongkir dibatasi, barang ≥ 0.
    const a = allocateReceipt({
      amountDue: 10_000n * R,
      shippingAmount: 15_000n * R,
      previous: [],
      amount: 10_000n * R,
    });
    assert.ok(a.goods >= 0n && a.shipping <= 10_000n * R);
    assert.equal(a.goods + a.shipping + a.excess, 10_000n * R);
    // Total porsi ongkir = ongkir tepat untuk receipt bertahap apa pun, juga pelunas yang
    // sangat kecil (DEF-R1A-89).
    for (const [goods, shipping, amounts] of [
      [2_000n, 15_000n, [10_414n, 6_582n, 4n]],
      [10_000n, 15_000n, [24_998n, 1n, 1n]],
      [1n, 15_000n, [7_000n, 7_000n, 1_000n, 1n]],
      [50_000n, 0n, [1n, 49_998n, 1n]],
      [2_000n, 15_000n, [16_999n, 5n]],
    ]) {
      const previous = [];
      const sum = { goods: 0n, shipping: 0n };
      for (const amount of amounts) {
        const x = allocateReceipt({
          amountDue: (goods + shipping) * R,
          shippingAmount: shipping * R,
          previous,
          amount: amount * R,
        });
        assert.ok(x.goods >= 0n && x.shipping >= 0n);
        sum.goods += x.goods;
        sum.shipping += x.shipping;
        previous.push(amount * R);
      }
      assert.deepEqual(sum, { goods: goods * R, shipping: shipping * R });
    }

    const fx = await payCompany();
    const o = await order(fx, { price: '25000.5000' });
    const due = (await q(`SELECT amount_due::text FROM payments WHERE id = $1`, [o.paymentId]))
      .rows[0].amount_due;
    assert.equal(due, '25001.0000');
    assert.equal(o.instructions.amount, '25001.0000');
    const up = await upload(fx, o.orderToken, jpeg());
    const res = await recordReceipt(
      staff(fx),
      receiptInput(o, up.proofId, fx, { amount: '25001' }),
    );
    assert.equal(res.paymentStatus, 'PAID');

    const masked = await getPayment(staff(fx), { paymentId: o.paymentId });
    assert.equal(masked.receipts[0].senderName, 'Budi S.');
    // Pilihan rekening tujuan form receipt: BANK aktif, nomor hanya 4 digit terakhir.
    assert.ok(masked.receiptAccounts.some((x) => x.id === fx.bank));
    assert.ok(masked.receiptAccounts.every((x) => (x.accountNumberLast4 ?? '').length <= 4));
    const readOnly = await getPayment(staff(fx, ['payment.read@COMPANY']), {
      paymentId: o.paymentId,
    });
    assert.deepEqual(readOnly.receiptAccounts, []);
    assert.equal(readOnly.canRecordReceipt, false);
    assert.equal(masked.canRecordReceipt, true);
    const full = await getPayment(staff(fx, [...PERMS, 'customer.read@COMPANY']), {
      paymentId: o.paymentId,
    });
    assert.equal(full.receipts[0].senderName, 'Budi Santoso');

    const detail = await getOrder(staff(fx, [...PERMS, 'order.read@COMPANY']), {
      orderId: o.orderId,
    });
    assert.equal(detail.paymentProofs.proofs.length, 1);
    assert.equal(detail.paymentProofs.receipts[0].amount, '25001.0000');
    const noPay = await getOrder(staff(fx, ['order.read@COMPANY']), { orderId: o.orderId });
    assert.equal(noPay.paymentProofs, null);

    // Job SLA paralel: tetap satu event per periode review.
    const fy = await payCompany();
    const o2 = await order(fy);
    await upload(fy, o2.orderToken, jpeg());
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(
        `UPDATE payments SET under_review_since = now() - interval '13 hours' WHERE id = $1`,
        [o2.paymentId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    await Promise.all([runReviewSlaJob(pool), runReviewSlaJob(pool), runReviewSlaJob(pool)]);
    const n = (
      await q(
        `SELECT count(*)::int AS n FROM outbox_events
          WHERE aggregate_id = $1 AND event_type = 'payment.review_sla_breached'`,
        [o2.paymentId],
      )
    ).rows[0].n;
    assert.equal(n, 1);
  });
});

// ---------------------------------------------------------------------------
// S5b — expiry, late payment, pembatalan, alert rasio (kontrak 10 §6)
// ---------------------------------------------------------------------------

/** Ubah kolom waktu tanpa trigger (sesi uji saja). */
async function backdate(sql, params) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    await c.query(sql, params);
    await c.query('COMMIT');
  } finally {
    c.release();
  }
}

const pastDeadline = (paymentId) =>
  backdate(`UPDATE payments SET deadline_at = now() - interval '1 minute' WHERE id = $1`, [
    paymentId,
  ]);

const status = async (o) =>
  (
    await q(
      `SELECT o.status AS order_status, p.status AS payment_status, p.expired_at
         FROM orders o JOIN payments p ON p.order_id = o.id WHERE o.id = $1`,
      [o.orderId],
    )
  ).rows[0];

/** Gudang PHYSICAL tambahan dengan lokasi default (satu transaksi: constraint deferred). */
async function extraWarehouse(fx) {
  const id = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
          status, created_by)
       VALUES ($1, $2, $3, $4, $4, 'PHYSICAL', true, 'ACTIVE', $5)`,
      [id, fx.tenantId, fx.co, `W-${id.slice(0, 6)}`, ACTOR],
    );
    await c.query(
      `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
          is_default, is_system, created_by)
       VALUES ($1, $2, $3, $4, 'MAIN', 'MAIN', true, false, $5)`,
      [randomUUID(), fx.tenantId, fx.co, id, ACTOR],
    );
    await c.query('COMMIT');
  } finally {
    c.release();
  }
  return id;
}

async function activeReservations(orderId) {
  return (
    await q(
      `SELECT r.id, r.expires_at FROM inventory_reservations r
         JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1 AND r.status = 'ACTIVE'`,
      [orderId],
    )
  ).rows;
}

async function refunds(paymentId) {
  return (
    await q(
      `SELECT reason, amount::text, status FROM refunds WHERE payment_id = $1 ORDER BY created_at`,
      [paymentId],
    )
  ).rows;
}

const ADMIN_PERMS = [...PERMS, 'order.cancel@COMPANY', 'order.read@COMPANY'];

describe('S5b expiry, late payment, pembatalan', () => {
  it('AT-PAY-10: expiry tepat sekali, reservasi dilepas, UNDER_REVIEW tidak di-expire', async () => {
    const fx = await payCompany();
    const a = await order(fx);
    const noTrack = await order(fx, { track: false });
    const review = await order(fx);
    await upload(fx, review.orderToken, jpeg());
    for (const o of [a, noTrack, review]) await pastDeadline(o.paymentId);
    assert.equal((await activeReservations(a.orderId)).length, 1);

    // Dua worker paralel.
    await Promise.all([runPaymentExpiryJob(pool), runPaymentExpiryJob(pool)]);
    for (const o of [a, noTrack]) {
      const st = await status(o);
      assert.equal(st.order_status, 'EXPIRED');
      assert.equal(st.payment_status, 'EXPIRED');
      assert.ok(st.expired_at);
    }
    assert.equal((await activeReservations(a.orderId)).length, 0, 'reservasi dilepas');
    const ev = (
      await q(
        `SELECT id, event_type FROM outbox_events
          WHERE aggregate_id = $1 AND event_type = 'order.expired'`,
        [a.orderId],
      )
    ).rows;
    assert.equal(ev.length, 1, 'tepat sekali');
    assert.equal(ev[0].id, uuidv5(`order-expire:${a.orderId}`));
    const hist = (
      await q(
        `SELECT reason FROM order_status_history WHERE order_id = $1 AND to_status = 'EXPIRED'`,
        [a.orderId],
      )
    ).rows;
    assert.deepEqual(
      hist.map((h) => h.reason),
      ['PAYMENT_EXPIRED'],
    );

    // UNDER_REVIEW tidak di-expire; setelah ditolak → job berikutnya meng-expire.
    assert.equal((await status(review)).payment_status, 'UNDER_REVIEW');
    const proof = (
      await q(`SELECT id FROM payment_proofs WHERE payment_id = $1`, [review.paymentId])
    ).rows[0].id;
    // Receipt dan job expiry bersamaan (order lain lewat batas waktu): tanpa deadlock.
    const conc = await order(fx);
    const concUp = await upload(fx, conc.orderToken, jpeg());
    const other = await order(fx);
    await pastDeadline(other.paymentId);
    const [concRes] = await Promise.all([
      recordReceipt(staff(fx), receiptInput(conc, concUp.proofId, fx)),
      runPaymentExpiryJob(pool),
    ]);
    assert.equal(concRes.paymentStatus, 'PAID');
    assert.equal((await status(other)).order_status, 'EXPIRED');

    await rejectProof(staff(fx), {
      proofId: proof,
      reason: 'Foto buram',
      idempotencyKey: randomUUID(),
    });
    assert.equal((await status(review)).payment_status, 'PENDING');
    await runPaymentExpiryJob(pool);
    assert.equal((await status(review)).order_status, 'EXPIRED');
  });

  it('AT-PAY-11: late payment — pulih, stok kurang, luar jendela, jendela tutup', async () => {
    const fx = await payCompany();

    // (a) Dalam jendela + stok ada → CONFIRMED (LATE_PAYMENT), reservasi tanpa kedaluwarsa.
    const ok = await order(fx);
    await pastDeadline(ok.paymentId);
    await runPaymentExpiryJob(pool);
    assert.equal((await status(ok)).order_status, 'EXPIRED');
    const v0 = await viewGuestOrder(sfCall(fx.site), { orderToken: ok.orderToken });
    assert.equal(v0.payment.latePaymentOpen, true);
    assert.equal(v0.payment.canUploadProof, true);
    assert.equal(v0.canCancel, false, 'order EXPIRED tidak dapat dibatalkan');
    const up = await upload(fx, ok.orderToken, jpeg());
    assert.equal(up.paymentStatus, 'EXPIRED');
    const queue = await reviewQueue(staff(fx), {});
    assert.equal(queue.items.find((i) => i.paymentId === ok.paymentId)?.isLatePayment, true);
    const res = await recordReceipt(staff(fx), receiptInput(ok, up.proofId, fx));
    assert.equal(res.paymentStatus, 'PAID');
    assert.equal(res.orderStatus, 'CONFIRMED');
    const rsv = await activeReservations(ok.orderId);
    assert.equal(rsv.length, 1);
    assert.equal(rsv[0].expires_at, null);
    const late = (
      await q(`SELECT late_payment FROM payment_receipts WHERE payment_id = $1`, [ok.paymentId])
    ).rows[0];
    assert.equal(late.late_payment, true);
    const restored = (
      await q(
        `SELECT count(*)::int AS n FROM outbox_events
          WHERE aggregate_id = $1 AND event_type = 'order.late_payment_restored'`,
        [ok.orderId],
      )
    ).rows[0].n;
    assert.equal(restored, 1);
    const reason = (
      await q(
        `SELECT reason FROM order_status_history WHERE order_id = $1 AND to_status = 'CONFIRMED'`,
        [ok.orderId],
      )
    ).rows[0].reason;
    assert.equal(reason, 'LATE_PAYMENT');

    // (b) Stok kurang → refund penuh, payment tertutup, unggah berikutnya ditolak.
    const short = await order(fx);
    await pastDeadline(short.paymentId);
    await runPaymentExpiryJob(pool);
    const upS = await upload(fx, short.orderToken, jpeg());
    await q(`UPDATE inventory_balances SET quantity_on_hand = 0 WHERE sku_id = $1`, [short.skuId]);
    const resS = await recordReceipt(staff(fx), receiptInput(short, upS.proofId, fx));
    assert.equal(resS.paymentStatus, 'EXPIRED');
    assert.equal(resS.orderStatus, 'EXPIRED');
    assert.deepEqual(await refunds(short.paymentId), [
      { reason: 'LATE_PAYMENT_UNRESERVABLE', amount: '25000.0000', status: 'REQUESTED' },
    ]);
    assert.equal((await activeReservations(short.orderId)).length, 0, 'savepoint dibatalkan');
    const closed = await rejectsCode(
      upload(fx, short.orderToken, jpeg()),
      'INVALID_STATE_TRANSITION',
      'tertutup',
    );
    assert.equal(closed.details.reason, 'PAYMENT_NOT_ACCEPTING_PROOF');
    const closedReceipt = await rejectsCode(
      recordReceipt(staff(fx), receiptInput(short, upS.proofId, fx)),
      'INVALID_STATE_TRANSITION',
      'receipt setelah tertutup',
    );
    assert.equal(closedReceipt.details.reason, 'PAYMENT_CLOSED');

    // (b2) Line tidak lagi dapat direservasi (SKU dinonaktifkan) → refund, bukan galat.
    const arch = await order(fx);
    await pastDeadline(arch.paymentId);
    await runPaymentExpiryJob(pool);
    const upA = await upload(fx, arch.orderToken, jpeg());
    await q(`UPDATE skus SET status = 'INACTIVE' WHERE id = $1`, [arch.skuId]);
    const resA = await recordReceipt(staff(fx), receiptInput(arch, upA.proofId, fx));
    assert.equal(resA.orderStatus, 'EXPIRED');
    assert.deepEqual(await refunds(arch.paymentId), [
      { reason: 'LATE_PAYMENT_UNRESERVABLE', amount: '25000.0000', status: 'REQUESTED' },
    ]);
    const leftover = (
      await q(
        `SELECT count(*)::int AS n FROM outbox_events o
          WHERE o.event_type = 'inventory.reserved' AND o.payload->'payload'->'lines' @> $1::jsonb`,
        [JSON.stringify([{ skuId: arch.skuId }])],
      )
    ).rows[0].n;
    assert.ok(leftover <= 1, 'tidak ada event reservasi dari savepoint yang dibatalkan');

    // (c) Luar jendela (bukti diunggah saat jendela masih buka) → refund LATE_PAYMENT_OUT_OF_WINDOW.
    const outW = await order(fx);
    await pastDeadline(outW.paymentId);
    await runPaymentExpiryJob(pool);
    const upO = await upload(fx, outW.orderToken, jpeg());
    await backdate(`UPDATE payments SET expired_at = now() - interval '8 days' WHERE id = $1`, [
      outW.paymentId,
    ]);
    const resO = await recordReceipt(staff(fx), receiptInput(outW, upO.proofId, fx));
    assert.equal(resO.paymentStatus, 'EXPIRED');
    assert.deepEqual(await refunds(outW.paymentId), [
      { reason: 'LATE_PAYMENT_OUT_OF_WINDOW', amount: '25000.0000', status: 'REQUESTED' },
    ]);

    // (d) Parsial dalam jendela, bukti berikutnya SUBMITTED, jendela tutup → job menolak bukti
    //     (PAYMENT_CLOSED) dan membuat refund sekali.
    const part = await order(fx);
    await pastDeadline(part.paymentId);
    await runPaymentExpiryJob(pool);
    const p1 = await upload(fx, part.orderToken, jpeg());
    const resP = await recordReceipt(
      staff(fx),
      receiptInput(part, p1.proofId, fx, { amount: '10000' }),
    );
    assert.equal(resP.paymentStatus, 'EXPIRED');
    const p2 = await upload(fx, part.orderToken, jpeg());
    await backdate(`UPDATE payments SET expired_at = now() - interval '8 days' WHERE id = $1`, [
      part.paymentId,
    ]);
    await runPaymentExpiryJob(pool);
    await runPaymentExpiryJob(pool);
    const pr = (
      await q(`SELECT status, reject_reason FROM payment_proofs WHERE id = $1`, [p2.proofId])
    ).rows[0];
    assert.deepEqual(pr, { status: 'REJECTED', reject_reason: 'PAYMENT_CLOSED' });
    assert.deepEqual(await refunds(part.paymentId), [
      { reason: 'LATE_PAYMENT_OUT_OF_WINDOW', amount: '10000.0000', status: 'REQUESTED' },
    ]);

    // (e) Jendela tutup tanpa penerimaan, bukti SUBMITTED → bukti ditolak saja, tanpa refund.
    const none = await order(fx);
    await pastDeadline(none.paymentId);
    await runPaymentExpiryJob(pool);
    const n1 = await upload(fx, none.orderToken, jpeg());
    await backdate(`UPDATE payments SET expired_at = now() - interval '8 days' WHERE id = $1`, [
      none.paymentId,
    ]);
    await runPaymentExpiryJob(pool);
    assert.equal(
      (await q(`SELECT reject_reason FROM payment_proofs WHERE id = $1`, [n1.proofId])).rows[0]
        .reject_reason,
      'PAYMENT_CLOSED',
    );
    assert.deepEqual(await refunds(none.paymentId), []);
  });

  it('AT-FUL-01: re-reservasi late payment mengikuti prioritas gudang storefront', async () => {
    const fx = await payCompany();
    const o = await order(fx, { qty: 2 });
    await pastDeadline(o.paymentId);
    await runPaymentExpiryJob(pool);
    const up = await upload(fx, o.orderToken, jpeg());
    // Stok default habis; gudang kedua di daftar prioritas punya stok.
    const w2 = await extraWarehouse(fx);
    await q(`UPDATE inventory_balances SET quantity_on_hand = 0 WHERE sku_id = $1`, [o.skuId]);
    await q(
      `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
          quantity_on_hand) VALUES ($1, $2, $3, $4, $5, 5)`,
      [randomUUID(), fx.tenantId, fx.co, w2, o.skuId],
    );
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
          value, version, created_by)
       VALUES ($1, $2, $3, $4, 'fulfillment.warehouse_priority', $5::jsonb, 1, $6)`,
      [randomUUID(), fx.tenantId, fx.co, fx.sf, JSON.stringify([fx.warehouse, w2]), ACTOR],
    );
    const res = await recordReceipt(
      staff(fx),
      receiptInput(o, up.proofId, fx, { amount: '50000' }),
    );
    assert.equal(res.orderStatus, 'CONFIRMED');
    const { rows } = await q(
      `SELECT r.warehouse_id, r.quantity::int AS qty FROM inventory_reservations r
         JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1 AND r.status = 'ACTIVE'`,
      [o.orderId],
    );
    assert.deepEqual(rows, [{ warehouse_id: w2, qty: 2 }]);

    // Tanpa gudang sellable sama sekali → tidak dapat direservasi → refund, bukan galat.
    const fy = await payCompany();
    const o2 = await order(fy);
    await pastDeadline(o2.paymentId);
    await runPaymentExpiryJob(pool);
    const up2 = await upload(fy, o2.orderToken, jpeg());
    await q(`UPDATE warehouses SET is_default = false, is_sellable = false WHERE company_id = $1`, [
      fy.co,
    ]);
    const res2 = await recordReceipt(staff(fy), receiptInput(o2, up2.proofId, fy));
    assert.equal(res2.orderStatus, 'EXPIRED');
    assert.deepEqual(await refunds(o2.paymentId), [
      { reason: 'LATE_PAYMENT_UNRESERVABLE', amount: '25000.0000', status: 'REQUESTED' },
    ]);
  });

  it('AT-PAY-12: pembatalan customer dan admin', async () => {
    const fx = await payCompany();

    // PLACED tanpa penerimaan (customer).
    const a = await order(fx);
    const ra = await cancelGuestOrder(sfCall(fx.site), { orderToken: a.orderToken });
    assert.deepEqual(ra, {
      orderId: a.orderId,
      orderStatus: 'CANCELLED',
      paymentStatus: 'CANCELLED',
      refundId: null,
    });
    assert.equal((await activeReservations(a.orderId)).length, 0);
    // Ulang setelah respons hilang → hasil yang sama (idempotensi alami).
    const again = await cancelGuestOrder(sfCall(fx.site), { orderToken: a.orderToken });
    assert.deepEqual(again, ra);

    // UNDER_REVIEW tanpa penerimaan (customer) → bukti ditolak sistem, tanpa refund.
    const u = await order(fx);
    const u1 = await upload(fx, u.orderToken, jpeg());
    const ru = await cancelGuestOrder(sfCall(fx.site), { orderToken: u.orderToken });
    assert.equal(ru.paymentStatus, 'CANCELLED');
    assert.equal(ru.refundId, null);
    const ue = (
      await q(
        `SELECT event_type, from_status, to_status FROM payment_events
          WHERE payment_id = $1 ORDER BY occurred_at, id`,
        [u.paymentId],
      )
    ).rows.map((e) => `${e.event_type}:${e.from_status}>${e.to_status}`);
    assert.deepEqual(ue.slice(-2), [
      'PROOF_REJECTED:UNDER_REVIEW>PENDING',
      'CANCELLED:PENDING>CANCELLED',
    ]);
    assert.equal(
      (await q(`SELECT reject_reason FROM payment_proofs WHERE id = $1`, [u1.proofId])).rows[0]
        .reject_reason,
      'ORDER_CANCELLED',
    );

    // PLACED dengan penerimaan parsial + bukti kedua sedang direview (customer).
    const b = await order(fx);
    const b1 = await upload(fx, b.orderToken, jpeg());
    await recordReceipt(staff(fx), receiptInput(b, b1.proofId, fx, { amount: '10000' }));
    const b2 = await upload(fx, b.orderToken, jpeg());
    const vb = await viewGuestOrder(sfCall(fx.site), { orderToken: b.orderToken });
    assert.equal(vb.canCancel, true);
    const rb = await cancelGuestOrder(sfCall(fx.site), { orderToken: b.orderToken });
    assert.equal(rb.paymentStatus, 'CANCELLED');
    const vb2 = await viewGuestOrder(sfCall(fx.site), { orderToken: b.orderToken });
    assert.deepEqual(vb2.payment.refunds, [
      {
        amount: '10000.0000',
        reason: 'ORDER_CANCELLED',
        status: 'PROCESSING',
        transferredOn: null,
      },
    ]);
    assert.equal(vb2.canCancel, false);
    assert.deepEqual(await refunds(b.paymentId), [
      { reason: 'ORDER_CANCELLED', amount: '10000.0000', status: 'REQUESTED' },
    ]);
    const pr = (
      await q(`SELECT status, reject_reason FROM payment_proofs WHERE id = $1`, [b2.proofId])
    ).rows[0];
    assert.deepEqual(pr, { status: 'REJECTED', reject_reason: 'ORDER_CANCELLED' });

    // CONFIRMED dengan kelebihan bayar yang sudah direfund (admin) → refund hanya sisa.
    const c = await order(fx);
    const c1 = await upload(fx, c.orderToken, jpeg());
    await recordReceipt(staff(fx), receiptInput(c, c1.proofId, fx, { amount: '30000' }));
    assert.deepEqual(await refunds(c.paymentId), [
      { reason: 'OVERPAYMENT', amount: '5000.0000', status: 'REQUESTED' },
    ]);
    await rejectsCode(
      cancelOrder(staff(fx, PERMS), {
        orderId: c.orderId,
        reason: 'Stok rusak',
        idempotencyKey: randomUUID(),
      }),
      'FORBIDDEN',
      'tanpa order.cancel',
    );
    const rc = await cancelOrder(staff(fx, ADMIN_PERMS), {
      orderId: c.orderId,
      reason: 'Stok rusak',
      idempotencyKey: randomUUID(),
    });
    assert.equal(rc.paymentStatus, 'PAID', 'payment PAID tetap PAID');
    assert.deepEqual(await refunds(c.paymentId), [
      { reason: 'OVERPAYMENT', amount: '5000.0000', status: 'REQUESTED' },
      { reason: 'ORDER_CANCELLED', amount: '25000.0000', status: 'REQUESTED' },
    ]);
    assert.equal((await activeReservations(c.orderId)).length, 0);
    const audit = (
      await q(
        `SELECT after_snapshot FROM audit_logs WHERE action = 'order.cancelled' AND resource_id = $1`,
        [c.orderId],
      )
    ).rows[0];
    assert.equal(audit.after_snapshot.reasonLength, 'Stok rusak'.length);

    // Admin membatalkan order PLACED.
    const pl = await order(fx);
    const rpl = await cancelOrder(staff(fx, ADMIN_PERMS), {
      orderId: pl.orderId,
      reason: 'Permintaan pembeli via telepon',
      idempotencyKey: randomUUID(),
    });
    assert.equal(rpl.paymentStatus, 'CANCELLED');
    const refundEvent = (
      await q(
        `SELECT payload FROM outbox_events WHERE event_type = 'refund.requested'
          AND aggregate_id = $1`,
        [rc.refundId],
      )
    ).rows[0];
    assert.equal(refundEvent.payload.payload.amount, '25000.0000');

    // EXPIRED → ORDER_NOT_CANCELLABLE.
    const d = await order(fx);
    await pastDeadline(d.paymentId);
    await runPaymentExpiryJob(pool);
    const ed = await rejectsCode(
      cancelOrder(staff(fx, ADMIN_PERMS), {
        orderId: d.orderId,
        reason: 'Coba batal',
        idempotencyKey: randomUUID(),
      }),
      'INVALID_STATE_TRANSITION',
      'expired',
    );
    assert.equal(ed.details.reason, 'ORDER_NOT_CANCELLABLE');
  });

  it('AT-PAY-13: alert rasio expired — ambang, minimum, sekali per 24 jam', async () => {
    const day = (placed, expired) => ({ placed, expired });
    const base = Array.from({ length: 14 }, () => day(10, 1));
    // Pembanding 0,1; rasio 0,5 > 0,3 dan 5 expired → alert.
    assert.equal(expiredRatioDecision(day(10, 5), base).alert, true);
    // Hanya 4 expired → tidak.
    assert.equal(expiredRatioDecision(day(8, 4), base).alert, false);
    // Rasio 0,3 tidak > 3 × 0,1 → tidak.
    assert.equal(expiredRatioDecision(day(20, 6), base).alert, false);
    // Hari dengan penyebut 0 diabaikan.
    assert.equal(
      expiredRatioDecision(day(10, 5), [day(0, 0), ...base.slice(1)]).baseline.toFixed(4),
      '0.1000',
    );

    const fx = await payCompany();
    const orders = [];
    for (let i = 0; i < 5; i += 1) orders.push(await order(fx));
    for (const o of orders) await pastDeadline(o.paymentId);
    await runPaymentExpiryJob(pool);
    await runExpiredRatioJob(pool);
    await runExpiredRatioJob(pool);
    const ev = (
      await q(
        `SELECT payload FROM outbox_events
          WHERE aggregate_id = $1 AND event_type = 'storefront.expired_ratio_spiked'`,
        [fx.sf],
      )
    ).rows;
    assert.equal(ev.length, 1, 'sekali per 24 jam');
    assert.equal(ev[0].payload.payload.expired24h, 5);
    // 25 jam kemudian boleh lagi.
    await runExpiredRatioJob(pool, { now: () => new Date(Date.now() + 25 * 3_600_000) });
    const later = (
      await q(
        `SELECT count(*)::int AS n FROM outbox_events
          WHERE aggregate_id = $1 AND event_type = 'storefront.expired_ratio_spiked'`,
        [fx.sf],
      )
    ).rows[0].n;
    // Jendela bergeser 25 jam: expiry tadi jatuh ke hari pembanding, 24 jam terakhir kosong →
    // tidak ada alert baru.
    assert.equal(later, 1);
  });
});
