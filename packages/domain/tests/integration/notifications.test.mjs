/**
 * R1a S5c — notifikasi email (kontrak docs/contracts/r1a/10-kontrak-pembayaran.md §7.1).
 *
 *   AT-PAY-14  Notifikasi idempotent (consumer + pengingat sekali per batas waktu), backoff +
 *              lease + batas 6 percobaan, alamat dicek ulang sebelum kirim, webhook Svix
 *              bertanda tangan (503 sebelum SENT, dedup, pemetaan status), tanpa alamat/token
 *              plaintext di tabel notifikasi.
 *              Tautan /pesanan/akses: order.redeemLink di sini; cookie + 303 + no-store di
 *              apps/storefront SSR-17.
 *
 * Data sintetis. Prasyarat: migration 0001…0019, role app_rw.
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  MemoryObjectStore,
  STRICT_POLICY_GATE,
  configurePolicyGate,
  ensureCompanyAccounting,
  ensureCompanyWarehouses,
  handleNotificationEvent,
  handleResendWebhook,
  hashOrderToken,
  placeGuestOrder,
  recipientHash,
  redeemOrderLink,
  rejectProof,
  reminderEventId,
  runNotificationSendJob,
  parseWebhookSecret,
  renderNotification,
  runPaymentReminderJob,
  seedRegistry,
  setCartLine,
  svixSignature,
  verifySvix,
  uploadGuestProof,
  cancelOrderLines,
  recordReceipt,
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

/** Envelope (kolom `payload` outbox menyimpan envelope kontrak R0 04 §2). */
async function envelope(eventType, aggregateId) {
  const { rows } = await q(
    `SELECT payload FROM outbox_events
      WHERE event_type = $1
        AND (aggregate_id = $2 OR payload #>> '{payload,orderId}' = $2::text)
      ORDER BY recorded_at DESC LIMIT 1`,
    [eventType, aggregateId],
  );
  assert.ok(rows[0], `event ${eventType} untuk ${aggregateId}`);
  return rows[0].payload;
}

/** Staf dengan `payment.proof.review` (penerima notifikasi admin). */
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

async function deliveries(orderId) {
  const { rows } = await q(
    `SELECT * FROM notification_deliveries WHERE order_id = $1 ORDER BY template_key, recipient_type`,
    [orderId],
  );
  return rows;
}

/** Ubah baris dengan trigger dilewati (khusus uji: simulasi data yang berubah di luar alur). */
async function raw(sql, params) {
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

/** Pengirim palsu: mencatat pesan; hasil per id delivery dapat diatur. */
function fakeSender(results = new Map()) {
  const sent = [];
  return {
    sent,
    results,
    sender: {
      send(message) {
        sent.push(message);
        const r = results.get(message.idempotencyKey);
        return Promise.resolve(
          typeof r === 'function' ? r() : (r ?? { kind: 'SENT', messageId: `m-${randomUUID()}` }),
        );
      },
    },
  };
}

const sendDeps = (sender, over = {}) => ({ sender, secrets: SECRETS, ...over });

async function placedWithDelivery(fx) {
  const o = await order(fx);
  const env = await envelope('order.placed', o.orderId);
  const out = await handleNotificationEvent(pool, SECRETS.identityKey, env);
  assert.deepEqual(out, { created: 1 });
  const [d] = await deliveries(o.orderId);
  return { o, d, env };
}

describe('S5c notifikasi email (AT-PAY-14)', () => {
  it('consumer: delivery idempotent, tanpa alamat plaintext, admin per pemegang permission', async () => {
    const fx = await payCompany();
    const rev = await reviewer(fx);
    const { o, d, env } = await placedWithDelivery(fx);
    // Relay mengirim ulang event → tidak ada baris kedua.
    assert.deepEqual(await handleNotificationEvent(pool, SECRETS.identityKey, env), { created: 0 });
    assert.equal(d.template_key, 'order_placed');
    assert.equal(d.status, 'PENDING');
    assert.equal(d.recipient_type, 'CUSTOMER');
    const email = (await q(`SELECT email FROM customer_accounts WHERE id = $1`, [d.recipient_id]))
      .rows[0].email;
    assert.ok(recipientHash(SECRETS.identityKey, fx.tenantId, email).equals(d.recipient_hash));
    assert.equal(d.recipient_ref, `customer:${d.recipient_id}:${d.recipient_hash.toString('hex')}`);
    // Tidak ada alamat atau token di baris mana pun.
    const all = await q(
      `SELECT to_jsonb(n)::text AS j FROM notification_deliveries n WHERE company_id = $1`,
      [fx.co],
    );
    for (const r of all.rows) {
      assert.ok(!r.j.includes('@'), 'tanpa alamat plaintext');
      assert.ok(!r.j.includes(o.orderToken), 'tanpa token');
    }

    // Bukti diunggah → customer + admin.
    const up = await upload(fx, o.orderToken, jpeg());
    const env2 = await envelope('payment.proof_uploaded', o.paymentId);
    assert.deepEqual(await handleNotificationEvent(pool, SECRETS.identityKey, env2), {
      created: 2,
    });
    const rows = await deliveries(o.orderId);
    const adminRow = rows.find((r) => r.template_key === 'payment_proof_new');
    assert.equal(adminRow.recipient_type, 'USER');
    assert.equal(adminRow.recipient_id, rev);
    assert.ok(rows.some((r) => r.template_key === 'payment_proof_received'));
    assert.ok(up.proofId);

    // Event di luar tabel → dilewati.
    assert.equal(
      await handleNotificationEvent(pool, SECRETS.identityKey, {
        ...env,
        event_name: 'order.fulfilled',
      }),
      'SKIPPED',
    );
  });

  it('kirim: Idempotency-Key = id delivery, tag tenant/company/delivery, tautan token, SENT', async () => {
    const fx = await payCompany();
    await q(
      `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type,
          status, is_primary, activated_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', 'ACTIVE', true, now(), $6)`,
      [randomUUID(), fx.tenantId, fx.co, fx.sf, `toko-${fx.co.slice(0, 8)}.solva.test`, ACTOR],
    );
    const { o, d } = await placedWithDelivery(fx);
    const f = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f.sender, { includeOrderLink: true }));
    const m = f.sent.find((x) => x.idempotencyKey === d.id);
    assert.ok(m, 'pesan terkirim');
    assert.equal(m.fromName, 'Toko');
    assert.match(m.subject, /Pesanan .* diterima/);
    assert.deepEqual(Object.fromEntries(m.tags.map((t) => [t.name, t.value])), {
      tenant_id: fx.tenantId,
      company_id: fx.co,
      delivery_id: d.id,
    });
    assert.ok(
      m.text.includes(`https://toko-${fx.co.slice(0, 8)}.solva.test/pesanan/akses/${o.orderToken}`),
    );
    assert.ok(m.text.includes('Bank Contoh 1234567890'), 'rekening transfer');
    assert.ok(m.text.includes('Rp25.000'), 'tagihan');
    const [after1] = await deliveries(o.orderId);
    assert.equal(after1.status, 'SENT');
    assert.equal(after1.attempts, 1);
    assert.ok(after1.provider_message_id.startsWith('m-'));

    // Token dicabut → email tanpa tautan (S5c 10 §7.2).
    await q(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [o.orderId]);
    const env = await envelope('order.placed', o.orderId);
    await handleNotificationEvent(pool, SECRETS.identityKey, { ...env, event_id: randomUUID() });
    const f2 = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f2.sender, { includeOrderLink: true }));
    const m2 = f2.sent.find((x) => x.tags.some((t) => t.value === fx.co));
    assert.ok(m2);
    assert.ok(!m2.text.includes('/pesanan/akses/'));
    assert.ok(hashOrderToken(o.orderToken));
  });

  it('retry: lease/backoff, gagal permanen, batas 6 percobaan, alamat berubah', async () => {
    const fx = await payCompany();
    const { o, d } = await placedWithDelivery(fx);
    const f = fakeSender(new Map([[d.id, { kind: 'RETRY', code: 'HTTP_503' }]]));
    await runNotificationSendJob(pool, sendDeps(f.sender));
    let [r] = await deliveries(o.orderId);
    assert.equal(r.status, 'PENDING');
    assert.equal(r.attempts, 1);
    assert.equal(r.last_error, 'HTTP_503');
    const lease = (r.next_attempt_at.getTime() - Date.now()) / 1000;
    assert.ok(lease > 30 && lease <= 61, `lease 60 detik, dapat ${String(lease)}`);
    // Lease belum habis → tidak diklaim lagi.
    await runNotificationSendJob(pool, sendDeps(f.sender));
    assert.equal(f.sent.filter((x) => x.idempotencyKey === d.id).length, 1);

    // Percobaan ke-6 gagal → FAILED.
    await q(
      `UPDATE notification_deliveries SET attempts = 5, next_attempt_at = now() - interval '1 second'
        WHERE id = $1`,
      [d.id],
    );
    await runNotificationSendJob(pool, sendDeps(f.sender));
    [r] = await deliveries(o.orderId);
    assert.equal(r.attempts, 6);
    assert.equal(r.status, 'FAILED');

    // Galat permanen langsung FAILED.
    const b = await placedWithDelivery(fx);
    const f2 = fakeSender(
      new Map([[b.d.id, { kind: 'FAILED', code: 'HTTP_422_validation_error' }]]),
    );
    await runNotificationSendJob(pool, sendDeps(f2.sender));
    [r] = await deliveries(b.o.orderId);
    assert.equal(r.status, 'FAILED');
    assert.equal(r.attempts, 1);

    // Alamat diganti setelah event (mis. perbaikan data lewat migrasi; trigger dilewati
    // khusus di uji ini) → tidak dikirim ke alamat baru.
    const c = await placedWithDelivery(fx);
    const raw = await admin.connect();
    try {
      await raw.query('BEGIN');
      await raw.query(`SET LOCAL session_replication_role = replica`);
      await raw.query(
        `UPDATE customer_accounts SET email = 'lain@contoh.test',
            email_normalized = 'lain@contoh.test' WHERE id = $1`,
        [c.d.recipient_id],
      );
      await raw.query('COMMIT');
    } finally {
      raw.release();
    }
    const f3 = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f3.sender));
    assert.equal(f3.sent.filter((x) => x.idempotencyKey === c.d.id).length, 0);
    [r] = await deliveries(c.o.orderId);
    assert.equal(r.status, 'FAILED');
    assert.equal(r.last_error, 'RECIPIENT_CHANGED');

    // Worker mati setelah klaim (lease habis) → diklaim lagi dengan kunci yang sama.
    const e = await placedWithDelivery(fx);
    await q(`UPDATE notification_deliveries SET attempts = 1 WHERE id = $1`, [e.d.id]);
    const f4 = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f4.sender));
    assert.equal(f4.sent.filter((x) => x.idempotencyKey === e.d.id).length, 1);
    [r] = await deliveries(e.o.orderId);
    assert.equal(r.attempts, 2);
    assert.equal(r.status, 'SENT');
  });

  it('bukti ditolak: alasan di email; pengingat sekali per batas waktu', async () => {
    const fx = await payCompany();
    await reviewer(fx);
    const o = await order(fx);
    const up = await upload(fx, o.orderToken, jpeg());
    await rejectProof(staff(fx), {
      proofId: up.proofId,
      reason: 'Foto buram <b>',
      idempotencyKey: randomUUID(),
    });
    const env = await envelope('payment.proof_rejected', o.paymentId);
    await handleNotificationEvent(pool, SECRETS.identityKey, env);
    const f = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f.sender));
    const m = f.sent.find(
      (x) => x.subject.includes('ditolak') && x.tags.some((t) => t.value === fx.co),
    );
    assert.ok(m);
    assert.ok(m.text.includes('Alasan: Foto buram <b>'));
    assert.ok(m.html.includes('Foto buram &lt;b&gt;'), 'HTML di-escape');

    // Pengingat: jendela 24 jam mencakup batas waktu order baru.
    const fx2 = await payCompany();
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, version,
          created_by)
       VALUES ($1, $2, $3, 'notifications.payment_reminder_hours_before', '24'::jsonb, 1, $4)`,
      [randomUUID(), fx2.tenantId, fx2.co, ACTOR],
    );
    const o2 = await order(fx2);
    await runPaymentReminderJob(pool, { identityKey: SECRETS.identityKey });
    await runPaymentReminderJob(pool, { identityKey: SECRETS.identityKey });
    const rem = (await deliveries(o2.orderId)).filter((r) => r.template_key === 'payment_reminder');
    assert.equal(rem.length, 1, 'satu pengingat');
    const deadline = (await q(`SELECT deadline_at FROM payments WHERE id = $1`, [o2.paymentId]))
      .rows[0].deadline_at;
    assert.equal(rem[0].event_id, reminderEventId(o2.paymentId, deadline));

    // Parameter 0 = mati.
    const fx3 = await payCompany();
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, version,
          created_by)
       VALUES ($1, $2, $3, 'notifications.payment_reminder_hours_before', '0'::jsonb, 1, $4)`,
      [randomUUID(), fx3.tenantId, fx3.co, ACTOR],
    );
    const o3 = await order(fx3);
    await runPaymentReminderJob(pool, { identityKey: SECRETS.identityKey });
    assert.equal((await deliveries(o3.orderId)).length, 0);
  });

  it('refund: nominal hanya bila payment punya satu refund (DEF-R1A-81)', async () => {
    const fx = await payCompany();
    const o = await order(fx, { qty: 3, price: '10000' });
    const up = await upload(fx, o.orderToken, jpeg());
    await recordReceipt(staff(fx), {
      paymentId: o.paymentId,
      proofId: up.proofId,
      amount: '30000',
      cashBankAccountId: fx.bank,
      transferDate: new Date().toISOString().slice(0, 10),
      senderName: 'Budi Santoso',
      checklist: { amount: true, date: true, account: true, sender: true },
      idempotencyKey: randomUUID(),
    });
    const { rows } = await q(`SELECT id FROM order_lines WHERE order_id = $1`, [o.orderId]);
    const refundEmail = async (qty) => {
      const v = await q(`SELECT updated_at FROM orders WHERE id = $1`, [o.orderId]);
      const r = await cancelOrderLines(staff(fx, ['order.cancel@COMPANY']), {
        orderId: o.orderId,
        expectedUpdatedAt: v.rows[0].updated_at.toISOString(),
        lines: [{ orderLineId: rows[0].id, qty }],
        reason: 'Stok rusak',
        idempotencyKey: randomUUID(),
      });
      await handleNotificationEvent(
        pool,
        SECRETS.identityKey,
        await envelope('refund.requested', r.refundId),
      );
      const f = fakeSender();
      await runNotificationSendJob(pool, sendDeps(f.sender));
      return f.sent.find(
        (x) => x.subject.includes('Pengembalian') && x.tags.some((t) => t.value === fx.co),
      ).text;
    };
    assert.match(await refundEmail('1'), /sebesar Rp\s?10\.000/);
    assert.doesNotMatch(await refundEmail('2'), /sebesar/);
  });

  it('webhook Svix: tanda tangan, 503 sebelum SENT, dedup global, pemetaan status', async () => {
    const key = randomBytes(24);
    const fx = await payCompany();
    const { o, d } = await placedWithDelivery(fx);
    const hook = (type, { id = `msg_${randomUUID()}`, tags, emailId, ts, sign = true } = {}) => {
      const body = Buffer.from(
        JSON.stringify({
          type,
          created_at: new Date().toISOString(),
          data: {
            email_id: emailId,
            tags: tags ?? { tenant_id: fx.tenantId, company_id: fx.co, delivery_id: d.id },
          },
        }),
      );
      const timestamp = String(ts ?? Math.floor(Date.now() / 1000));
      return {
        id,
        input: {
          svixId: id,
          svixTimestamp: timestamp,
          svixSignature: sign
            ? `v1,${randomBytes(32).toString('base64')} v1,${svixSignature(key, id, timestamp, body)}`
            : `v1,${randomBytes(32).toString('base64')}`,
          body,
        },
      };
    };
    const call = (h) => handleResendWebhook(pool, key, h.input);

    assert.deepEqual(await call(hook('email.delivered', { sign: false, emailId: 'x' })), {
      status: 401,
      outcome: 'INVALID_SIGNATURE',
    });
    assert.equal(
      (
        await call(
          hook('email.delivered', { emailId: 'x', ts: Math.floor(Date.now() / 1000) - 600 }),
        )
      ).outcome,
      'INVALID_SIGNATURE',
      'timestamp lama',
    );
    // Masih PENDING → 503 tanpa dedup.
    const early = hook('email.delivered', { emailId: 'belum' });
    assert.deepEqual(await call(early), { status: 503, outcome: 'NOT_SENT_YET' });
    assert.equal(
      (
        await q(`SELECT 1 FROM notification_webhook_events WHERE provider_event_id = $1`, [
          early.id,
        ])
      ).rowCount,
      0,
    );

    const f = fakeSender(new Map([[d.id, { kind: 'SENT', messageId: `re_${d.id}` }]]));
    await runNotificationSendJob(pool, sendDeps(f.sender));
    const emailId = `re_${d.id}`;
    // Svix mengulang event yang sama setelah SENT tercatat → diproses.
    const retried = hook('email.delivered', { id: early.id, emailId });
    assert.equal((await call(retried)).outcome, 'UPDATED');
    let [r] = await deliveries(o.orderId);
    assert.equal(r.status, 'DELIVERED');
    assert.ok(r.delivered_at);
    assert.equal((await call(retried)).outcome, 'DUPLICATE');

    assert.equal((await call(hook('email.delivered', { emailId: 'lain' }))).outcome, 'MISMATCH');
    assert.equal((await call(hook('email.opened', { emailId }))).outcome, 'IGNORED_TYPE');
    assert.equal(
      (await call(hook('email.bounced', { emailId, tags: { tenant_id: 'x' } }))).outcome,
      'NO_TAGS',
    );
    // Tag tenant lain → tidak terlihat (RLS) → 200 tanpa perubahan.
    const other = await payCompany();
    assert.equal(
      (
        await call(
          hook('email.bounced', {
            emailId,
            tags: { tenant_id: other.tenantId, company_id: other.co, delivery_id: d.id },
          }),
        )
      ).outcome,
      'NOT_FOUND',
    );
    assert.equal((await call(hook('email.complained', { emailId }))).outcome, 'UPDATED');
    [r] = await deliveries(o.orderId);
    assert.equal(r.status, 'COMPLAINED');
    // COMPLAINED → DELIVERED tidak sah: event tercatat, status tetap.
    assert.equal((await call(hook('email.delivered', { emailId }))).outcome, 'NO_TRANSITION');

    // suppressed → BOUNCED + SUPPRESSED (DEF-R1A-80).
    const s = await placedWithDelivery(fx);
    const f2 = fakeSender(new Map([[s.d.id, { kind: 'SENT', messageId: `re_${s.d.id}` }]]));
    await runNotificationSendJob(pool, sendDeps(f2.sender));
    const h2 = hook('email.suppressed', {
      emailId: `re_${s.d.id}`,
      tags: { tenant_id: fx.tenantId, company_id: fx.co, delivery_id: s.d.id },
    });
    assert.equal((await call(h2)).outcome, 'UPDATED');
    [r] = await deliveries(s.o.orderId);
    assert.equal(r.status, 'BOUNCED');
    assert.equal(r.last_error, 'SUPPRESSED');
  });
});

describe('S5c notifikasi — tambahan review #158', () => {
  it('Svix: vektor uji resmi + secret whsec_', () => {
    const key = parseWebhookSecret('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    const body = Buffer.from('{"test": 2432232314}');
    assert.equal(
      svixSignature(key, 'msg_p5jXN8AQM9LWM0D4loKWxJek', '1614265330', body),
      'g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
    );
    assert.ok(
      verifySvix(
        key,
        {
          id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
          timestamp: '1614265330',
          signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
        },
        body,
        new Date(1614265330 * 1000),
      ),
    );
    assert.throws(() => parseWebhookSecret('whsec_x'), /tidak sah/);
  });

  it('klaim: attempts 6 → FAILED tanpa kirim; lease belum habis tidak diklaim', async () => {
    const fx = await payCompany();
    const a = await placedWithDelivery(fx);
    await q(`UPDATE notification_deliveries SET attempts = 6 WHERE id = $1`, [a.d.id]);
    const f = fakeSender();
    const errors = [];
    await runNotificationSendJob(pool, sendDeps(f.sender, { onError: (_c, e) => errors.push(e) }));
    assert.equal(f.sent.filter((x) => x.idempotencyKey === a.d.id).length, 0);
    let [r] = await deliveries(a.o.orderId);
    assert.equal(r.status, 'FAILED');
    assert.equal(r.last_error, 'MAX_ATTEMPTS');

    const b = await placedWithDelivery(fx);
    await q(
      `UPDATE notification_deliveries SET attempts = 1, next_attempt_at = now() + interval '1 minute'
        WHERE id = $1`,
      [b.d.id],
    );
    await runNotificationSendJob(pool, sendDeps(f.sender));
    assert.equal(f.sent.filter((x) => x.idempotencyKey === b.d.id).length, 0, 'lease aktif');
    await q(
      `UPDATE notification_deliveries SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [b.d.id],
    );
    await runNotificationSendJob(pool, sendDeps(f.sender));
    assert.equal(f.sent.filter((x) => x.idempotencyKey === b.d.id).length, 1, 'lease habis');
    [r] = await deliveries(b.o.orderId);
    assert.equal(r.attempts, 2);
    assert.ok(!JSON.stringify(errors.map(String)).includes('@'), 'galat tanpa alamat');
  });

  it('consumer: late payment tidak menggandakan konfirmasi; template rasio tanpa nama toko', async () => {
    const fx = await payCompany();
    const { env } = await placedWithDelivery(fx);
    const late = {
      ...env,
      event_id: randomUUID(),
      event_name: 'payment.paid',
      payload: { ...env.payload, latePayment: true },
    };
    assert.deepEqual(await handleNotificationEvent(pool, SECRETS.identityKey, late), {
      created: 0,
    });
    const normal = { ...late, event_id: randomUUID(), payload: { ...env.payload } };
    assert.deepEqual(await handleNotificationEvent(pool, SECRETS.identityKey, normal), {
      created: 1,
    });
    const r = renderNotification('expired_ratio_spiked', { storefrontName: 'Solva' });
    assert.ok(!r.subject.includes('Solva') && !r.text.includes('di Solva'));
  });

  it('pengingat basi (payment tidak PENDING lagi) → FAILED OBSOLETE tanpa kirim', async () => {
    const fx = await payCompany();
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, version,
          created_by)
       VALUES ($1, $2, $3, 'notifications.payment_reminder_hours_before', '24'::jsonb, 1, $4)`,
      [randomUUID(), fx.tenantId, fx.co, ACTOR],
    );
    const o = await order(fx);
    await runPaymentReminderJob(pool, { identityKey: SECRETS.identityKey });
    await raw(`UPDATE payments SET status = 'EXPIRED', expired_at = now() WHERE id = $1`, [
      o.paymentId,
    ]);
    const f = fakeSender();
    await runNotificationSendJob(pool, sendDeps(f.sender));
    const [r] = (await deliveries(o.orderId)).filter((x) => x.template_key === 'payment_reminder');
    assert.equal(r.status, 'FAILED');
    assert.equal(r.last_error, 'OBSOLETE');
    assert.equal(f.sent.filter((x) => x.idempotencyKey === r.id).length, 0);
  });

  it('webhook: delivery FAILED → 200 tanpa perubahan; dedup svix-id global lintas tenant', async () => {
    const key = randomBytes(24);
    const sign = (id, tags, emailId, type = 'email.delivered') => {
      const body = Buffer.from(JSON.stringify({ type, data: { email_id: emailId, tags } }));
      const ts = String(Math.floor(Date.now() / 1000));
      return {
        svixId: id,
        svixTimestamp: ts,
        svixSignature: `v1,${svixSignature(key, id, ts, body)}`,
        body,
      };
    };
    const fx = await payCompany();
    const a = await placedWithDelivery(fx);
    await q(`UPDATE notification_deliveries SET status = 'FAILED' WHERE id = $1`, [a.d.id]);
    const tagsA = { tenant_id: fx.tenantId, company_id: fx.co, delivery_id: a.d.id };
    assert.deepEqual(
      await handleResendWebhook(pool, key, sign(`msg_${randomUUID()}`, tagsA, 're_x')),
      {
        status: 200,
        outcome: 'NOT_SENT',
      },
    );
    assert.equal((await deliveries(a.o.orderId))[0].status, 'FAILED');

    // Dua tenant, satu id event Svix: hanya yang pertama tercatat.
    const svixId = `msg_${randomUUID()}`;
    const send = async (f) => {
      const { o, d } = await placedWithDelivery(f);
      const s = fakeSender(new Map([[d.id, { kind: 'SENT', messageId: `re_${d.id}` }]]));
      await runNotificationSendJob(pool, sendDeps(s.sender));
      return { o, d, tags: { tenant_id: f.tenantId, company_id: f.co, delivery_id: d.id } };
    };
    const x = await send(fx);
    const other = await payCompany();
    const y = await send(other);
    assert.equal(
      (await handleResendWebhook(pool, key, sign(svixId, x.tags, `re_${x.d.id}`))).outcome,
      'UPDATED',
    );
    assert.equal(
      (await handleResendWebhook(pool, key, sign(svixId, y.tags, `re_${y.d.id}`))).outcome,
      'DUPLICATE',
    );
    assert.equal((await deliveries(y.o.orderId))[0].status, 'SENT');
  });
});

describe('S5c tautan email (AT-PAY-14, 10 §7.2)', () => {
  it('order.redeemLink: hanya sah/tidak; token dicabut atau storefront lain → tidak sah', async () => {
    const fx = await payCompany();
    const o = await order(fx);
    assert.deepEqual(await redeemOrderLink(sfCall(fx.site), { orderToken: o.orderToken }), {
      valid: true,
    });
    assert.deepEqual(await redeemOrderLink(sfCall(fx.site), { orderToken: 'x'.repeat(43) }), {
      valid: false,
    });
    assert.deepEqual(await redeemOrderLink(sfCall(fx.site), { orderToken: 'pendek' }), {
      valid: false,
    });
    const other = await payCompany();
    assert.deepEqual(await redeemOrderLink(sfCall(other.site), { orderToken: o.orderToken }), {
      valid: false,
    });
    await q(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [o.orderId]);
    assert.deepEqual(await redeemOrderLink(sfCall(fx.site), { orderToken: o.orderToken }), {
      valid: false,
    });
  });
});
