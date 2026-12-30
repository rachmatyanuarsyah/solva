/**
 * R1a S4a — checkout guest, halaman order, opsi checkout
 * (kontrak docs/contracts/r1a/09-kontrak-checkout.md §2.0, §3, §4; ADR-0046).
 *
 *   AT-CHK-01 [K] Token cart/order company A tidak dapat dipakai lewat storefront company B.
 *   AT-CHK-02 [K] Checkout atomik: stok kurang → tidak ada order/line/riwayat/payment/
 *                 reservasi/event, cart tetap ACTIVE, reservasi lain tidak berubah.
 *   AT-CHK-03 [K] Idempotency: key sama → order dan token sama tanpa reservasi ganda; payload
 *                 berbeda → IDEMPOTENCY_CONFLICT; PRICE_CHANGED lalu ulang key sama → berhasil.
 *   AT-CHK-04     Repricing: harga berubah → PRICE_CHANGED; dua line berubah saling menutup →
 *                 tetap PRICE_CHANGED; snapshot line (price_source, item, estimasi cost).
 *   AT-CHK-05 [K] Batas guest email/perangkat/IP → UNPAID_ORDER_LIMIT_REACHED tanpa dimensi;
 *                 dua checkout paralel identitas sama tidak sama-sama lolos; qty per SKU →
 *                 QTY_LIMIT_EXCEEDED.
 *   AT-CHK-06     Metode kirim: FLAT_RATE menambah ongkir + wajib alamat; PICKUP tanpa ongkir;
 *                 metode INACTIVE/storefront lain ditolak; ubah tarif tidak mengubah order lama.
 *   AT-CHK-07 [K] Order tanpa payment gateway: payment PENDING, amount_due = total, batas waktu
 *                 = placed_at + 6 jam = reservasi expires_at; tanpa rekening →
 *                 INTEGRATION_NOT_CONFIGURED.
 *   AT-CHK-08 [K] Gerbang kebijakan: tanpa pengesahan → POLICY_APPROVAL_REQUIRED (details tanpa ID
 *                 versi); PRE_SIGNOFF_TEST hanya diterima dengan konfigurasi staging + flag.
 *   AT-CHK-09     Nomor order SO-YYYY-NNNNNN berurutan per company; event order.placed.
 *   AT-CHK-12     Email customer yang sudah ada: nama/telepon record tidak berubah; snapshot
 *                 memuat identitas yang diisi.
 *   AT-CHK-13     SKU tanpa lacak stok tanpa reservasi (gudang NULL); tanpa gudang sellable →
 *                 INTEGRATION_NOT_CONFIGURED.
 *   AT-CHK-15     order.view tersamar; token dicabut/status akhir + 30 hari (dihitung dari
 *                 riwayat status) → NOT_FOUND.
 *   AT-CHK-16     checkout.options: metode kirim, mode captcha efektif OFF tanpa verifier,
 *                 transferReady; captcha wajib dengan verifier → VALIDATION_FAILED; penyedia
 *                 error → PROVIDER_UNAVAILABLE; replay dengan token captcha bekas → hasil asal;
 *                 ADAPTIVE: bucket ≥ 50% atau perangkat/IP dekat batas → wajib, email tidak;
 *                 hostname hasil captcha harus host storefront; site key di options.
 *   AT-CHK-17     Pajak (modul tax.vat aktif): harga belum termasuk pajak → pajak ditambahkan;
 *                 termasuk pajak → total tidak berubah (tanpa pajak ganda).
 *   AT-CHK-18     Probe batas: `expected` salah dengan email yang sudah di batas →
 *                 PRICE_CHANGED (bukan UNPAID_ORDER_LIMIT_REACHED); urutan baris `expected`
 *                 tidak mengubah hash idempotency.
 *
 * Data sintetis. Prasyarat: migration 0001…0016, role app_rw.
 */
/* global process, Buffer */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  STRICT_POLICY_GATE,
  cancelAccountOrder,
  claimOrders,
  listAccountOrders,
  listClaimableOrders,
  listCustomerAddresses,
  saveCustomerAddress,
  MemoryObjectStore,
  uploadAccountProof,
  viewAccountOrder,
  configurePolicyGate,
  ensureCompanyWarehouses,
  captchaIdempotencyKey,
  getCheckoutOptions,
  hashOrderToken,
  placeGuestOrder,
  seedRegistry,
  setCartLine,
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

function coCall(site, { ip, captcha, host = 'toko.test', usage } = {}) {
  ipSeq += 1;
  return {
    ...sfCall(site),
    secrets: SECRETS,
    clientIp: ip ?? `10.9.${String(Math.floor(ipSeq / 250))}.${String((ipSeq % 250) + 1)}`,
    requestHost: host,
    ...(usage === undefined ? {} : { checkoutBucketUsage: usage }),
    ...(captcha === undefined ? {} : { captcha }),
  };
}

/** Verifier palsu: token `lolos` sah di host `toko.test`; `lain` sah di host lain. */
function fakeVerifier(seen = []) {
  return {
    siteKey: '1x00000000000000000000AA',
    async verify(t, ip, key) {
      seen.push([t, ip, key]);
      if (t === 'lolos') return { ok: true, hostname: 'toko.test', action: 'checkout' };
      if (t === 'lain') return { ok: true, hostname: 'penyerang.test', action: 'checkout' };
      if (t === 'aksi') return { ok: true, hostname: 'toko.test', action: 'login' };
      return { ok: false, hostname: null, action: null };
    },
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

async function orderRow(orderId) {
  return (await q(`SELECT * FROM orders WHERE id = $1`, [orderId])).rows[0];
}

/** Gudang PHYSICAL tambahan dengan lokasi default (satu transaksi: constraint deferred). */
async function extraWarehouse(fx, { sellable = true } = {}) {
  const id = randomUUID();
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
          status, created_by)
       VALUES ($1, $2, $3, $4, $4, 'PHYSICAL', $5, 'ACTIVE', $6)`,
      [id, fx.tenantId, fx.co, `W-${id.slice(0, 6)}`, sellable, ACTOR],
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

async function setStock(fx, warehouseId, skuId, qty) {
  await q(
    `INSERT INTO inventory_balances (id, tenant_id, company_id, warehouse_id, sku_id,
        quantity_on_hand)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, company_id, warehouse_id, sku_id)
       DO UPDATE SET quantity_on_hand = EXCLUDED.quantity_on_hand`,
    [randomUUID(), fx.tenantId, fx.co, warehouseId, skuId, qty],
  );
}

async function setPriority(fx, warehouseIds) {
  await q(
    `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
        value, version, created_by)
     VALUES ($1, $2, $3, $4, 'fulfillment.warehouse_priority', $5::jsonb, 1, $6)`,
    [randomUUID(), fx.tenantId, fx.co, fx.sf, JSON.stringify(warehouseIds), ACTOR],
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
  configurePolicyGate(STRICT_POLICY_GATE);
  await pool?.end();
  await admin?.end();
});

describe('S4a checkout guest', () => {
  it('AT-CHK-07/09 [K]: order PLACED, payment PENDING, reservasi, nomor, event, snapshot', async () => {
    const fx = await company();
    const s1 = await sku(fx, { price: '25000', cost: '12000.5' }); // pool tanpa riwayat cost
    const token = await cartWith(fx, [[s1, 2]]);
    const res = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(token, [{ skuId: s1, unitPrice: '25000', qty: 2 }], {
        shippingMethodId: fx.pickup,
      }),
    );
    const year = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jakarta',
      year: 'numeric',
    }).format(new Date());
    assert.equal(res.orderNumber, `SO-${year}-000001`);
    assert.match(res.orderToken, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(res.totals, {
      subtotal: '50000.0000',
      shipping: '0.0000',
      tax: '0.0000',
      total: '50000.0000',
      pricesIncludeTax: true,
    });
    assert.equal(res.instructions.amount, '50000.0000');
    assert.equal(res.instructions.reference, res.orderNumber);
    assert.deepEqual(res.instructions.accounts, [
      { bankName: 'Bank Contoh', accountNumber: '1234567890', accountHolder: 'PT Co' },
    ]);

    const o = await orderRow(res.orderId);
    assert.equal(o.status, 'PLACED');
    assert.equal(o.created_actor_type, 'CUSTOMER');
    assert.equal(o.payment_deadline_at.getTime() - o.placed_at.getTime(), 6 * 3_600_000);
    assert.equal(Buffer.compare(o.access_token_hash, hashOrderToken(res.orderToken)), 0);
    assert.equal(o.snapshot.customer.phone, '+6281234567890');
    assert.equal(o.snapshot.shippingMethod.code, 'AMBIL');
    const { rows: pay } = await q(`SELECT * FROM payments WHERE order_id = $1`, [res.orderId]);
    assert.equal(pay[0].status, 'PENDING');
    assert.equal(pay[0].amount_due, '50000.0000');
    assert.equal(pay[0].unique_code_mode, 'NONE');
    assert.equal(pay[0].deadline_at.getTime(), o.payment_deadline_at.getTime());
    const { rows: lines } = await q(`SELECT * FROM order_lines WHERE order_id = $1`, [res.orderId]);
    assert.equal(lines[0].price_source, 'SKU_BASE');
    assert.equal(
      lines[0].estimated_unit_cost,
      null,
      'pool belum pernah punya cost → NULL (09 §4.2)',
    );
    assert.equal(lines[0].warehouse_id, fx.warehouse);
    const { rows: resv } = await q(
      `SELECT * FROM inventory_reservations WHERE source_id = $1 AND status = 'ACTIVE'`,
      [lines[0].id],
    );
    assert.equal(resv.length, 1);
    assert.equal(resv[0].expires_at.getTime(), o.payment_deadline_at.getTime());
    const { rows: hist } = await q(`SELECT * FROM order_status_history WHERE order_id = $1`, [
      res.orderId,
    ]);
    assert.deepEqual(
      hist.map((h) => [h.from_status, h.to_status, h.actor_type]),
      [[null, 'PLACED', 'CUSTOMER']],
    );
    const { rows: ev } = await q(
      `SELECT payload FROM outbox_events WHERE event_type = 'order.placed' AND aggregate_id = $1`,
      [res.orderId],
    );
    assert.equal(ev.length, 1);
    assert.equal(ev[0].payload.payload.orderNumber, res.orderNumber);
    const { rows: cart } = await q(
      `SELECT status FROM carts WHERE token_hash = sha256($1::bytea)`,
      [Buffer.from(token)],
    );
    assert.equal(cart[0].status, 'CONVERTED');

    // Order kedua: nomor berikutnya; cart lama tidak dapat dipakai lagi.
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(token, [{ skuId: s1, unitPrice: '25000', qty: 2 }], {
          shippingMethodId: fx.pickup,
        }),
      ),
      'VALIDATION_FAILED',
      'cart CONVERTED',
    );
    const t2 = await cartWith(fx, [[s1, 1]]);
    const r2 = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(t2, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
        shippingMethodId: fx.pickup,
      }),
    );
    assert.equal(r2.orderNumber, `SO-${year}-000002`);
  });

  it('AT-CHK-02 [K]: stok kurang → tidak ada yang tersimpan', async () => {
    const fx = await company();
    const ok = await sku(fx, { stock: 10 });
    const scarce = await sku(fx, { stock: 1 });
    const token = await cartWith(fx, [
      [ok, 2],
      [scarce, 2],
    ]);
    const before = await q(
      `SELECT (SELECT count(*) FROM inventory_reservations WHERE company_id = $1)::int AS r,
              (SELECT next_value FROM document_sequences WHERE company_id = $1 AND doc_type = 'SO')
                AS seq`,
      [fx.co],
    );
    const err = await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(
          token,
          [
            { skuId: ok, unitPrice: '25000', qty: 2 },
            { skuId: scarce, unitPrice: '25000', qty: 2 },
          ],
          { shippingMethodId: fx.pickup },
        ),
      ),
      'INSUFFICIENT_STOCK',
      'stok kurang',
    );
    assert.deepEqual(err.details, { skuId: scarce }, 'tanpa id gudang');
    const counts = await q(
      `SELECT (SELECT count(*) FROM orders WHERE company_id = $1)::int AS o,
              (SELECT count(*) FROM payments WHERE company_id = $1)::int AS p,
              (SELECT count(*) FROM order_lines WHERE company_id = $1)::int AS l,
              (SELECT count(*) FROM customer_accounts WHERE company_id = $1)::int AS c,
              (SELECT count(*) FROM inventory_reservations WHERE company_id = $1)::int AS r,
              (SELECT count(*) FROM outbox_events WHERE company_id = $1
                 AND event_type IN ('order.placed', 'inventory.reserved'))::int AS e,
              (SELECT next_value FROM document_sequences WHERE company_id = $1 AND doc_type = 'SO')
                AS seq`,
      [fx.co],
    );
    assert.deepEqual(counts.rows[0], {
      o: 0,
      p: 0,
      l: 0,
      c: 0,
      r: before.rows[0].r,
      e: 0,
      seq: before.rows[0].seq,
    });
    const { rows: bal } = await q(
      `SELECT quantity_reserved FROM inventory_balances WHERE sku_id = $1`,
      [ok],
    );
    assert.equal(Number(bal[0].quantity_reserved), 0, 'reservasi SKU lain tidak tersisa');
    const { rows: cart } = await q(`SELECT status FROM carts WHERE company_id = $1`, [fx.co]);
    assert.equal(cart[0].status, 'ACTIVE');
  });

  it('AT-CHK-03 [K]: idempotency', async () => {
    const fx = await company();
    const s1 = await sku(fx, { price: '25000' });
    const token = await cartWith(fx, [[s1, 1]]);
    const input = checkoutInput(token, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
      shippingMethodId: fx.pickup,
    });
    const call = coCall(fx.site);
    const a = await placeGuestOrder(call, input);
    const b = await placeGuestOrder({ ...call, correlationId: randomUUID() }, input);
    assert.deepEqual(b, a, 'hasil asal + token sama');
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM inventory_reservations r
         JOIN order_lines l ON l.id = r.source_id WHERE l.order_id = $1`,
      [a.orderId],
    );
    assert.equal(rows[0].n, 1, 'tanpa reservasi ganda');
    const { rows: stored } = await q(
      `SELECT response_body FROM idempotency_records WHERE idempotency_key = $1`,
      [input.idempotencyKey],
    );
    assert.equal(
      JSON.stringify(stored[0].response_body).includes(a.orderToken),
      false,
      'token tidak disimpan',
    );
    await rejectsCode(
      placeGuestOrder(call, { ...input, deviceId: randomUUID() }),
      'IDEMPOTENCY_CONFLICT',
      'payload berbeda',
    );

    // PRICE_CHANGED tidak mencatat key: ulang dengan key sama + expected baru → berhasil.
    const t2 = await cartWith(fx, [[s1, 1]]);
    const stale = checkoutInput(t2, [{ skuId: s1, unitPrice: '20000', qty: 1 }], {
      shippingMethodId: fx.pickup,
    });
    await rejectsCode(placeGuestOrder(coCall(fx.site), stale), 'PRICE_CHANGED', 'harga basi');
    const fixed = {
      ...stale,
      expected: { lines: [{ skuId: s1, unitPrice: '25000' }], shippingAmount: '0', total: '25000' },
    };
    const ok = await placeGuestOrder(coCall(fx.site), fixed);
    assert.ok(ok.orderId);
  });

  it('AT-CHK-04: repricing', async () => {
    const fx = await company();
    const s1 = await sku(fx, { price: '10000' });
    const s2 = await sku(fx, { price: '20000' });
    const token = await cartWith(fx, [
      [s1, 1],
      [s2, 1],
    ]);
    await q(`UPDATE skus SET base_price = 12000 WHERE id = $1`, [s1]);
    const err = await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(
          token,
          [
            { skuId: s1, unitPrice: '10000', qty: 1 },
            { skuId: s2, unitPrice: '20000', qty: 1 },
          ],
          { shippingMethodId: fx.pickup },
        ),
      ),
      'PRICE_CHANGED',
      'harga naik',
    );
    assert.equal(err.details.total, '32000.0000');
    // Dua harga berubah saling menutup: total sama, tetap PRICE_CHANGED.
    await q(`UPDATE skus SET base_price = 18000 WHERE id = $1`, [s2]);
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(
          token,
          [
            { skuId: s1, unitPrice: '10000', qty: 1 },
            { skuId: s2, unitPrice: '20000', qty: 1 },
          ],
          { shippingMethodId: fx.pickup, total: '30000' },
        ),
      ),
      'PRICE_CHANGED',
      'perubahan saling menutup',
    );
    // Price list channel: snapshot sumber + item.
    const list = randomUUID();
    const item = randomUUID();
    await q(
      `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
       VALUES ($1, $2, $3, $4, 'PL', 'ACTIVE', now(), $5)`,
      [list, fx.tenantId, fx.co, fx.channel, ACTOR],
    );
    await q(
      `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
          effective_from, created_by)
       VALUES ($1, $2, $3, $4, $5, 9000, now() - interval '1 day', $6)`,
      [item, fx.tenantId, fx.co, list, s1, ACTOR],
    );
    const res = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(
        token,
        [
          { skuId: s1, unitPrice: '9000', qty: 1 },
          { skuId: s2, unitPrice: '18000', qty: 1 },
        ],
        { shippingMethodId: fx.pickup },
      ),
    );
    const { rows } = await q(
      `SELECT sku_id, price_source, price_list_id, price_list_item_id, unit_price
         FROM order_lines WHERE order_id = $1 ORDER BY line_no`,
      [res.orderId],
    );
    assert.deepEqual(
      rows.map((r) => [r.sku_id, r.price_source, r.price_list_item_id, r.unit_price]),
      [
        [s1, 'CHANNEL', item, '9000.0000'],
        [s2, 'SKU_BASE', null, '18000.0000'],
      ],
    );
  });

  it('AT-CHK-05 [K]: batas guest + qty + paralel', async () => {
    const fx = await company();
    const s1 = await sku(fx, { price: '1000', stock: 1000 });
    const place = async (over = {}) => {
      const token = await cartWith(fx, [[s1, over.qty ?? 1]]);
      const input = checkoutInput(token, [{ skuId: s1, unitPrice: '1000', qty: over.qty ?? 1 }], {
        shippingMethodId: fx.pickup,
      });
      if (over.email) input.customer.email = over.email;
      if (over.deviceId) input.deviceId = over.deviceId;
      return placeGuestOrder(coCall(fx.site, { ip: over.ip }), input);
    };
    // Email: 2 order belum lunas → ketiga ditolak (huruf besar/spasi dinormalkan).
    await place({ email: 'sari@contoh.test' });
    await place({ email: ' SARI@contoh.test' });
    const e = await rejectsCode(
      place({ email: 'Sari@Contoh.test' }),
      'UNPAID_ORDER_LIMIT_REACHED',
      'email',
    );
    assert.equal(e.details, undefined, 'dimensi tidak disebut');
    // Perangkat.
    const dev = randomUUID();
    await place({ deviceId: dev });
    await place({ deviceId: dev });
    await rejectsCode(place({ deviceId: dev }), 'UNPAID_ORDER_LIMIT_REACHED', 'perangkat');
    // IP: 5.
    for (let i = 0; i < 5; i += 1) await place({ ip: '203.0.113.50' });
    await rejectsCode(place({ ip: '203.0.113.50' }), 'UNPAID_ORDER_LIMIT_REACHED', 'IP');
    // Qty per SKU (default 10).
    await rejectsCode(place({ qty: 11 }), 'QTY_LIMIT_EXCEEDED', 'qty > 10');

    // Paralel: batas email 1 (parameter storefront), dua checkout bersamaan → satu lolos.
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key, value,
          version, created_by)
       VALUES ($1, $2, $3, $4, 'checkout.guest.max_unpaid_orders', '1', 1, $5)`,
      [randomUUID(), fx.tenantId, fx.co, fx.sf, ACTOR],
    );
    const email = `paralel-${randomUUID().slice(0, 6)}@contoh.test`;
    const inputs = [];
    for (let i = 0; i < 2; i += 1) {
      const token = await cartWith(fx, [[s1, 1]]);
      const input = checkoutInput(token, [{ skuId: s1, unitPrice: '1000', qty: 1 }], {
        shippingMethodId: fx.pickup,
      });
      input.customer.email = email;
      inputs.push(input);
    }
    const results = await Promise.allSettled(
      inputs.map((i) => placeGuestOrder(coCall(fx.site), i)),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'hanya satu lolos');
    assert.equal(
      results.find((r) => r.status === 'rejected').reason.code,
      'UNPAID_ORDER_LIMIT_REACHED',
    );
  });

  it('AT-CHK-06: metode kirim', async () => {
    const fx = await company();
    const other = await company();
    const s1 = await sku(fx, { price: '20000' });
    const token = await cartWith(fx, [[s1, 1]]);
    const base = [{ skuId: s1, unitPrice: '20000', qty: 1 }];
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(token, base, { shippingMethodId: fx.flat, shippingAmount: '15000' }),
      ),
      'VALIDATION_FAILED',
      'FLAT_RATE tanpa alamat',
    );
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(token, base, { shippingMethodId: fx.flat, extra: { address: ADDRESS } }),
      ),
      'PRICE_CHANGED',
      'ongkir tidak dihitung klien',
    );
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(token, base, {
          shippingMethodId: other.flat,
          shippingAmount: '15000',
          extra: { address: ADDRESS },
        }),
      ),
      'VALIDATION_FAILED',
      'metode company lain',
    );
    const res = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(token, base, {
        shippingMethodId: fx.flat,
        shippingAmount: '15000',
        extra: { address: ADDRESS },
      }),
    );
    assert.equal(res.totals.total, '35000.0000');
    const o = await orderRow(res.orderId);
    assert.equal(o.shipping_amount, '15000.0000');
    assert.equal(o.snapshot.address.city, 'Bandung');
    // Ubah tarif tidak mengubah order lama; metode INACTIVE ditolak.
    await q(`UPDATE shipping_methods SET flat_fee = 99000, status = 'INACTIVE' WHERE id = $1`, [
      fx.flat,
    ]);
    assert.equal((await orderRow(res.orderId)).shipping_amount, '15000.0000');
    const t2 = await cartWith(fx, [[s1, 1]]);
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(t2, base, {
          shippingMethodId: fx.flat,
          shippingAmount: '99000',
          extra: { address: ADDRESS },
        }),
      ),
      'VALIDATION_FAILED',
      'metode INACTIVE',
    );
  });

  it('AT-CHK-07 [K]: tanpa rekening transfer → INTEGRATION_NOT_CONFIGURED', async () => {
    const fx = await company({ transfer: false });
    const s1 = await sku(fx);
    const token = await cartWith(fx, [[s1, 1]]);
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(token, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
          shippingMethodId: fx.pickup,
        }),
      ),
      'INTEGRATION_NOT_CONFIGURED',
      'tanpa rekening',
    );
    const opts = await getCheckoutOptions(sfCall(fx.site), { cartToken: token });
    assert.equal(opts.transferReady, false);
  });

  it('AT-CHK-08 [K]: gerbang kebijakan', async () => {
    const fx = await company({ approve: false });
    const s1 = await sku(fx);
    const input = async () =>
      checkoutInput(await cartWith(fx, [[s1, 1]]), [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
        shippingMethodId: fx.pickup,
      });
    const err = await rejectsCode(
      placeGuestOrder(coCall(fx.site), await input()),
      'POLICY_APPROVAL_REQUIRED',
      'tanpa pengesahan',
    );
    assert.deepEqual(err.details, { reason: 'STORE_NOT_READY' });
    await approval(fx.tenantId, fx.co, 'PRE_SIGNOFF_TEST');
    await rejectsCode(
      placeGuestOrder(coCall(fx.site), await input()),
      'POLICY_APPROVAL_REQUIRED',
      'PRE_SIGNOFF_TEST tanpa flag',
    );
    configurePolicyGate({ deploymentEnv: 'staging', allowPreSignoffTest: true });
    try {
      const ok = await placeGuestOrder(coCall(fx.site), await input());
      assert.ok(ok.orderId, 'staging + flag menerima PRE_SIGNOFF_TEST');
    } finally {
      configurePolicyGate(STRICT_POLICY_GATE);
    }
  });

  it('AT-CHK-12/13: customer tidak ditimpa; SKU tanpa stok; tanpa gudang sellable', async () => {
    const fx = await company();
    const svc = await sku(fx, { price: '5000', track: false });
    const email = `tetap-${randomUUID().slice(0, 6)}@contoh.test`;
    const first = checkoutInput(
      await cartWith(fx, [[svc, 1]]),
      [{ skuId: svc, unitPrice: '5000', qty: 1 }],
      {
        shippingMethodId: fx.pickup,
      },
    );
    first.customer = { email, fullName: 'Pemilik Asli', phone: '081111111111' };
    const r1 = await placeGuestOrder(coCall(fx.site), first);
    const second = checkoutInput(
      await cartWith(fx, [[svc, 1]]),
      [{ skuId: svc, unitPrice: '5000', qty: 1 }],
      {
        shippingMethodId: fx.pickup,
      },
    );
    second.customer = { email: email.toUpperCase(), fullName: 'Penyusup', phone: '082222222222' };
    const r2 = await placeGuestOrder(coCall(fx.site), second);
    const { rows: cust } = await q(
      `SELECT full_name, phone FROM customer_accounts WHERE company_id = $1 AND email_normalized = $2`,
      [fx.co, email],
    );
    assert.deepEqual(cust[0], { full_name: 'Pemilik Asli', phone: '+6281111111111' });
    assert.equal((await orderRow(r2.orderId)).snapshot.customer.fullName, 'Penyusup');
    assert.equal(
      (await orderRow(r1.orderId)).customer_account_id,
      (await orderRow(r2.orderId)).customer_account_id,
    );
    const { rows: lines } = await q(
      `SELECT warehouse_id, estimated_unit_cost FROM order_lines WHERE order_id = $1`,
      [r1.orderId],
    );
    assert.deepEqual(lines[0], { warehouse_id: null, estimated_unit_cost: null });

    const tracked = await sku(fx);
    const tToken = await cartWith(fx, [[tracked, 1]]);
    await q(`UPDATE warehouses SET is_default = false WHERE company_id = $1`, [fx.co]);
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site),
        checkoutInput(tToken, [{ skuId: tracked, unitPrice: '25000', qty: 1 }], {
          shippingMethodId: fx.pickup,
        }),
      ),
      'INTEGRATION_NOT_CONFIGURED',
      'tanpa gudang sellable',
    );
  });

  it('AT-CHK-01/15 [K]: lintas company dan halaman order', async () => {
    const A = await company();
    const B = await company();
    const sA = await sku(A, { price: '25000' });
    const tokenA = await cartWith(A, [[sA, 1]]);
    await rejectsCode(
      placeGuestOrder(
        coCall(B.site),
        checkoutInput(tokenA, [{ skuId: sA, unitPrice: '25000', qty: 1 }], {
          shippingMethodId: B.pickup,
        }),
      ),
      'VALIDATION_FAILED',
      'cart A lewat storefront B',
    );
    const input = checkoutInput(tokenA, [{ skuId: sA, unitPrice: '25000', qty: 1 }], {
      shippingMethodId: A.flat,
      shippingAmount: '15000',
      extra: { address: ADDRESS },
    });
    input.customer = {
      email: 'rahasia@gmail.com',
      fullName: 'Rina Amelia Putri',
      phone: '081298765432',
    };
    const res = await placeGuestOrder(coCall(A.site), input);
    const view = await viewGuestOrder(sfCall(A.site), { orderToken: res.orderToken });
    assert.ok(view.lines.every((l) => /^\S+$/.test(l.skuCode)));
    assert.equal(view.orderNumber, res.orderNumber);
    assert.deepEqual(view.customer, {
      email: 'ra***@gmail.com',
      phone: '+62***5432',
      fullName: 'Rina A. P.',
    });
    assert.equal(view.shipping.city, 'Bandung');
    assert.equal(view.payment.status, 'PENDING');
    assert.equal(view.payment.accounts.length, 1);
    const json = JSON.stringify(view);
    assert.doesNotMatch(
      json,
      /Melati|companyId|cost|hash/i,
      'tanpa alamat lengkap, company, cost, hash',
    );
    await rejectsCode(
      viewGuestOrder(sfCall(B.site), { orderToken: res.orderToken }),
      'NOT_FOUND',
      'token A lewat B',
    );
    await rejectsCode(
      viewGuestOrder(sfCall(A.site), { orderToken: 'x' }),
      'NOT_FOUND',
      'token salah bentuk',
    );
    // Status akhir: masa tenggang dari riwayat status, bukan updated_at.
    await q(`UPDATE orders SET status = 'EXPIRED', updated_at = now() WHERE id = $1`, [
      res.orderId,
    ]);
    await q(
      `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status, to_status,
          actor_type, occurred_at)
       VALUES ($1, $2, $3, $4, 'PLACED', 'EXPIRED', 'SYSTEM', now() - interval '31 days')`,
      [randomUUID(), A.tenantId, A.co, res.orderId],
    );
    await rejectsCode(
      viewGuestOrder(sfCall(A.site), { orderToken: res.orderToken }),
      'NOT_FOUND',
      'status akhir > 30 hari',
    );
  });

  it('AT-CHK-15b: token dicabut → NOT_FOUND', async () => {
    const fx = await company();
    const s1 = await sku(fx, { track: false });
    const res = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(await cartWith(fx, [[s1, 1]]), [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
        shippingMethodId: fx.pickup,
      }),
    );
    await viewGuestOrder(sfCall(fx.site), { orderToken: res.orderToken });
    await q(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [res.orderId]);
    await rejectsCode(
      viewGuestOrder(sfCall(fx.site), { orderToken: res.orderToken }),
      'NOT_FOUND',
      'token dicabut',
    );
  });

  it('AT-CHK-17: pajak tanpa hitung ganda', async () => {
    for (const includeTax of [false, true]) {
      const fx = await company();
      await q(
        `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
         VALUES ($1, $2, $3, 'tax.vat', 'ACTIVE', $4)`,
        [randomUUID(), fx.tenantId, fx.co, ACTOR],
      );
      for (const [k, v] of [
        ['tax.vat_rate', '0.11'],
        ['tax.prices_include_tax', includeTax],
      ]) {
        await q(
          `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, version,
              created_by)
           VALUES ($1, $2, $3, $4, $5::jsonb, 1, $6)`,
          [randomUUID(), fx.tenantId, fx.co, k, JSON.stringify(v), ACTOR],
        );
      }
      const s1 = await sku(fx, { price: '10000', track: false });
      const token = await cartWith(fx, [[s1, 3]]);
      const goods = includeTax ? 30000 : 33300;
      const res = await placeGuestOrder(
        coCall(fx.site),
        checkoutInput(token, [{ skuId: s1, unitPrice: '10000', qty: 3 }], {
          shippingMethodId: fx.flat,
          shippingAmount: '15000',
          total: String(goods + 15000),
          extra: { address: ADDRESS },
        }),
      );
      assert.equal(res.totals.pricesIncludeTax, includeTax);
      assert.equal(res.totals.tax, includeTax ? '2973.0000' : '3300.0000', 'ongkir di luar DPP');
      assert.equal(res.totals.total, `${String(goods + 15000)}.0000`);
      const { rows } = await q(
        `SELECT tax_amount, line_net_amount FROM order_lines WHERE order_id = $1`,
        [res.orderId],
      );
      assert.deepEqual(rows[0], {
        tax_amount: includeTax ? '2973.0000' : '3300.0000',
        line_net_amount: includeTax ? '27027.0000' : '30000.0000',
      });
      assert.deepEqual((await orderRow(res.orderId)).snapshot.tax.modules, ['tax.vat']);
    }
  });

  it('AT-CHK-18: probe batas murah tidak membedakan email; urutan expected', async () => {
    const fx = await company();
    const s1 = await sku(fx, { price: '1000', track: false });
    const s2 = await sku(fx, { price: '2000', track: false });
    const email = `korban-${randomUUID().slice(0, 6)}@contoh.test`;
    for (let i = 0; i < 2; i += 1) {
      const input = checkoutInput(
        await cartWith(fx, [[s1, 1]]),
        [{ skuId: s1, unitPrice: '1000', qty: 1 }],
        { shippingMethodId: fx.pickup },
      );
      input.customer.email = email;
      await placeGuestOrder(coCall(fx.site), input);
    }
    const probe = checkoutInput(
      await cartWith(fx, [[s1, 1]]),
      [{ skuId: s1, unitPrice: '1', qty: 1 }],
      { shippingMethodId: fx.pickup },
    );
    probe.customer.email = email;
    await rejectsCode(placeGuestOrder(coCall(fx.site), probe), 'PRICE_CHANGED', 'expected salah');

    const token = await cartWith(fx, [
      [s1, 1],
      [s2, 1],
    ]);
    const input = checkoutInput(
      token,
      [
        { skuId: s1, unitPrice: '1000', qty: 1 },
        { skuId: s2, unitPrice: '2000', qty: 1 },
      ],
      { shippingMethodId: fx.pickup },
    );
    const call = coCall(fx.site);
    const first = await placeGuestOrder(call, input);
    const reordered = {
      ...input,
      expected: { ...input.expected, lines: [...input.expected.lines].reverse() },
    };
    assert.equal((await placeGuestOrder(call, reordered)).orderId, first.orderId);
  });

  it('AT-CHK-16: checkout.options dan captcha', async () => {
    const fx = await company();
    const s1 = await sku(fx);
    const token = await cartWith(fx, [[s1, 2]]);
    const opts = await getCheckoutOptions(sfCall(fx.site), { cartToken: token });
    assert.equal(opts.captchaMode, 'OFF', 'tanpa verifier');
    assert.equal(opts.guestCheckoutEnabled, true);
    assert.equal(opts.transferReady, true);
    assert.equal(opts.maxQtyPerSku, 10);
    assert.deepEqual(
      opts.shippingMethods.map((m) => [m.code, m.fee]),
      [
        ['AMBIL', '0.0000'],
        ['KURIR', '15000.0000'],
      ],
    );
    assert.equal(opts.cart.subtotal, '50000.0000');
    const seen = [];
    const verifier = fakeVerifier(seen);
    const withVerifier = await getCheckoutOptions(
      { ...sfCall(fx.site), captcha: verifier },
      { cartToken: token },
    );
    assert.equal(withVerifier.captchaMode, 'ADAPTIVE');
    assert.equal(withVerifier.captchaSiteKey, verifier.siteKey);
    assert.equal(opts.captchaSiteKey, null, 'tanpa verifier: tanpa site key');
    const input = checkoutInput(token, [{ skuId: s1, unitPrice: '25000', qty: 2 }], {
      shippingMethodId: fx.pickup,
    });
    // ADAPTIVE, bucket < 50%, perangkat/IP baru → tanpa captcha, penyedia tidak dipanggil.
    const t0 = await cartWith(fx, [[s1, 1]]);
    const free = await placeGuestOrder(
      coCall(fx.site, { captcha: verifier, usage: 0.2 }),
      checkoutInput(t0, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
        shippingMethodId: fx.pickup,
      }),
    );
    assert.ok(free.orderId);
    assert.equal(seen.length, 0);
    // Bucket ≥ 50% → wajib.
    const err = await rejectsCode(
      placeGuestOrder(
        coCall(fx.site, { captcha: verifier, ip: '198.51.100.9', usage: 0.5 }),
        input,
      ),
      'VALIDATION_FAILED',
      'tanpa token captcha',
    );
    assert.ok('captchaToken' in err.details.fieldErrors);
    // Token sah dari host lain → ditolak (hostname harus host storefront).
    await rejectsCode(
      placeGuestOrder(coCall(fx.site, { captcha: verifier, ip: '198.51.100.9', usage: 0.5 }), {
        ...input,
        captchaToken: 'lain',
      }),
      'VALIDATION_FAILED',
      'hostname lain',
    );
    // Token dari widget dengan action lain → ditolak.
    await rejectsCode(
      placeGuestOrder(coCall(fx.site, { captcha: verifier, ip: '198.51.100.9', usage: 0.5 }), {
        ...input,
        captchaToken: 'aksi',
      }),
      'VALIDATION_FAILED',
      'action lain',
    );
    const ok = await placeGuestOrder(
      coCall(fx.site, { captcha: verifier, ip: '198.51.100.9', usage: 0.5, host: 'TOKO.test:443' }),
      { ...input, captchaToken: 'lolos' },
    );
    assert.ok(ok.orderId);
    assert.deepEqual(
      seen.at(-1),
      ['lolos', '198.51.100.9', captchaIdempotencyKey(input.idempotencyKey, 'lolos')],
      'IP mentah + kunci idempotency turunan (checkout ‖ token) ke penyedia',
    );
    // Retry setelah timeout dengan token captcha yang sama (sekali pakai): hasil asal.
    const used = {
      siteKey: 'x',
      async verify() {
        return { ok: false, hostname: null, action: null };
      },
    };
    const again = await placeGuestOrder(coCall(fx.site, { captcha: used, usage: 1 }), {
      ...input,
      captchaToken: 'lolos',
    });
    assert.equal(again.orderId, ok.orderId);
    assert.equal(again.orderToken, ok.orderToken);
    // Perangkat tinggal satu order dari batas (default 2) → wajib walau bucket rendah;
    // email yang sudah punya order TIDAK memicu captcha (DEF-R1A-65).
    const device = randomUUID();
    const tA = await cartWith(fx, [[s1, 1]]);
    const inA = checkoutInput(tA, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
      shippingMethodId: fx.pickup,
    });
    await placeGuestOrder(coCall(fx.site, { captcha: verifier }), { ...inA, deviceId: device });
    const tB = await cartWith(fx, [[s1, 1]]);
    const inB = checkoutInput(tB, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
      shippingMethodId: fx.pickup,
    });
    await rejectsCode(
      placeGuestOrder(coCall(fx.site, { captcha: verifier }), { ...inB, deviceId: device }),
      'VALIDATION_FAILED',
      'perangkat dekat batas',
    );
    const tC = await cartWith(fx, [[s1, 1]]);
    const inC = checkoutInput(tC, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
      shippingMethodId: fx.pickup,
    });
    const sameEmail = await placeGuestOrder(coCall(fx.site, { captcha: verifier }), {
      ...inC,
      customer: inA.customer,
    });
    assert.ok(sameEmail.orderId, 'email dekat batas tidak memunculkan captcha');
    // IP tinggal satu order dari batas per IP (default 5) → wajib.
    const ipNear = '198.51.100.77';
    for (let i = 0; i < 4; i += 1) {
      const t = await cartWith(fx, [[s1, 1]]);
      await placeGuestOrder(
        coCall(fx.site, { ip: ipNear }),
        checkoutInput(t, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
          shippingMethodId: fx.pickup,
        }),
      );
    }
    const tIp = await cartWith(fx, [[s1, 1]]);
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site, { captcha: verifier, ip: ipNear }),
        checkoutInput(tIp, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
          shippingMethodId: fx.pickup,
        }),
      ),
      'VALIDATION_FAILED',
      'IP dekat batas',
    );
    // Mode uji (kunci uji Cloudflare): hostname/action tidak dicocokkan.
    const testVerifier = {
      siteKey: '1x00000000000000000000AA',
      testMode: true,
      async verify() {
        return { ok: true, hostname: 'example.com', action: null };
      },
    };
    const tT = await cartWith(fx, [[s1, 1]]);
    const testOk = await placeGuestOrder(
      coCall(fx.site, { captcha: testVerifier, usage: 1 }),
      checkoutInput(tT, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
        shippingMethodId: fx.pickup,
        extra: { captchaToken: 'XXXX.DUMMY.TOKEN.XXXX' },
      }),
    );
    assert.ok(testOk.orderId);
    // Penyedia tidak terjangkau → PROVIDER_UNAVAILABLE.
    const down = {
      siteKey: 'x',
      async verify() {
        throw new Error('timeout');
      },
    };
    const t3 = await cartWith(fx, [[s1, 1]]);
    await rejectsCode(
      placeGuestOrder(
        coCall(fx.site, { captcha: down, usage: 1 }),
        checkoutInput(t3, [{ skuId: s1, unitPrice: '25000', qty: 1 }], {
          shippingMethodId: fx.pickup,
          extra: { captchaToken: 'x' },
        }),
      ),
      'PROVIDER_UNAVAILABLE',
      'penyedia error',
    );
  });

  it('AT-FUL-01: checkout mengikuti prioritas gudang storefront dan memecah reservasi', async () => {
    const fx = await company();
    const w2 = await extraWarehouse(fx);
    const s1 = await sku(fx, { price: '25000', stock: 2 });
    await setStock(fx, w2, s1, 5);
    await setPriority(fx, [w2, fx.warehouse]);
    // 6 > stok gudang mana pun → dipecah: 5 dari w2 (prioritas pertama) + 1 dari default.
    const res = await placeGuestOrder(
      coCall(fx.site),
      checkoutInput(await cartWith(fx, [[s1, 6]]), [{ skuId: s1, unitPrice: '25000', qty: 6 }], {
        shippingMethodId: fx.pickup,
      }),
    );
    const { rows: rsv } = await q(
      `SELECT r.warehouse_id, r.quantity::int AS qty FROM inventory_reservations r
         JOIN order_lines l ON l.id = r.source_id
        WHERE l.order_id = $1 AND r.status = 'ACTIVE' ORDER BY r.quantity DESC`,
      [res.orderId],
    );
    assert.deepEqual(rsv, [
      { warehouse_id: w2, qty: 5 },
      { warehouse_id: fx.warehouse, qty: 1 },
    ]);
    const { rows: lines } = await q(`SELECT warehouse_id FROM order_lines WHERE order_id = $1`, [
      res.orderId,
    ]);
    assert.equal(lines[0].warehouse_id, w2, 'gudang line = gudang alokasi pertama');

    // Daftar hanya berisi gudang yang tidak sellable → fallback default company.
    const off = await extraWarehouse(fx, { sellable: false });
    const fy = await company();
    const s2 = await sku(fy, { price: '25000', stock: 3 });
    await setPriority(fy, [off]);
    const r2 = await placeGuestOrder(
      coCall(fy.site),
      checkoutInput(await cartWith(fy, [[s2, 1]]), [{ skuId: s2, unitPrice: '25000', qty: 1 }], {
        shippingMethodId: fy.pickup,
      }),
    );
    assert.equal(
      (await q(`SELECT warehouse_id FROM order_lines WHERE order_id = $1`, [r2.orderId])).rows[0]
        .warehouse_id,
      fy.warehouse,
    );
  });
});

// ---------------------------------------------------------------------------
// S2b PR 3: customer yang masuk (kontrak R1a 18 §6)
// ---------------------------------------------------------------------------

async function account(fx, email = `ani-${randomUUID().slice(0, 8)}@contoh.test`) {
  const id = randomUUID();
  await q(
    `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name)
     VALUES ($1, $2, $3, $4, $4, 'Ani')`,
    [id, fx.tenantId, fx.co, email],
  );
  return { id, email, session: { customerAccountId: id } };
}

/** Isi cart akun lalu siapkan input checkout-nya. */
async function accountCheckout(fx, who, skuId, { qty = 1, extra = {} } = {}) {
  await setCartLine(sfCall(fx.site), { skuId, qty }, who.id);
  return checkoutInput(undefined, [{ skuId, qty, unitPrice: '25000' }], {
    shippingMethodId: fx.pickup,
    extra,
  });
}

const asCustomer = (fx, who, opts) => ({ ...coCall(fx.site, opts), accountId: who.id });

describe('S2b checkout dan pesanan customer', () => {
  it('AT-ACC-06: email terkunci, batas waktu 24 jam, order masuk akun, tanpa token', async () => {
    const fx = await company();
    const who = await account(fx);
    const item = await sku(fx);
    const input = await accountCheckout(fx, who, item);
    const result = await placeGuestOrder(asCustomer(fx, who), input);
    assert.equal(result.orderToken, '');
    const row = await orderRow(result.orderId);
    assert.equal(row.customer_account_id, who.id);
    assert.ok(row.account_linked_at !== null);
    assert.equal(row.snapshot.customer.email, who.email);
    assert.ok(row.access_token_hash !== null, 'tautan email tetap berfungsi');
    const hours = (row.payment_deadline_at - row.placed_at) / 3_600_000;
    assert.equal(hours, 24);
    // Kirim ulang: hasil asal, tetap tanpa token.
    const again = await placeGuestOrder(asCustomer(fx, who), input);
    assert.deepEqual([again.orderId, again.orderToken], [result.orderId, '']);
    // Kunci milik checkout customer tidak dapat diputar ulang sebagai tamu.
    await rejectsCode(
      placeGuestOrder(coCall(fx.site), { ...input, cartToken: await cartWith(fx, [[item, 1]]) }),
      'IDEMPOTENCY_CONFLICT',
      'replay sebagai tamu',
    );
  });

  it('AT-ACC-06: batas 3 per akun tahan paralel; order tamu tidak dihitung', async () => {
    const fx = await company();
    const who = await account(fx);
    const item = await sku(fx);
    // Order tamu dengan email yang sama tidak menghabiskan batas akun.
    const guest = checkoutInput(await cartWith(fx, [[item, 1]]), [
      { skuId: item, qty: 1, unitPrice: '25000' },
    ]);
    guest.shippingMethodId = fx.pickup;
    guest.customer.email = who.email;
    await placeGuestOrder(coCall(fx.site), guest);
    for (let i = 0; i < 2; i += 1) {
      await placeGuestOrder(asCustomer(fx, who), await accountCheckout(fx, who, item));
    }
    const last = await accountCheckout(fx, who, item);
    const results = await Promise.allSettled([
      placeGuestOrder(asCustomer(fx, who), last),
      placeGuestOrder(asCustomer(fx, who), { ...last, idempotencyKey: randomUUID() }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    await rejectsCode(
      placeGuestOrder(asCustomer(fx, who), await accountCheckout(fx, who, item)),
      'UNPAID_ORDER_LIMIT_REACHED',
      'order ke-4',
    );
  });

  it('AT-ACC-06: batas jumlah lepas sesudah satu pesanan dibayar; tamu dimatikan', async () => {
    const fx = await company();
    const who = await account(fx);
    const item = await sku(fx);
    await q(
      `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
          value, created_by)
       VALUES ($1, $2, $3, $4, 'checkout.guest.enabled', 'false', $5)`,
      [randomUUID(), fx.tenantId, fx.co, fx.sf, ACTOR],
    );
    const big = await accountCheckout(fx, who, item, { qty: 11 });
    await rejectsCode(
      placeGuestOrder(asCustomer(fx, who), big),
      'QTY_LIMIT_EXCEEDED',
      'belum pernah bayar',
    );
    const small = await accountCheckout(fx, who, item);
    const paid = await placeGuestOrder(asCustomer(fx, who), small);
    // Pesanan yang belum dibayar tidak melepas batas.
    await rejectsCode(
      placeGuestOrder(asCustomer(fx, who), await accountCheckout(fx, who, item, { qty: 11 })),
      'QTY_LIMIT_EXCEEDED',
      'belum dibayar',
    );
    await q(
      `INSERT INTO order_status_history (id, tenant_id, company_id, order_id, from_status,
          to_status, actor_type, occurred_at)
       VALUES ($1, $2, $3, $4, 'PLACED', 'CONFIRMED', 'SYSTEM', now())`,
      [randomUUID(), fx.tenantId, fx.co, paid.orderId],
    );
    await placeGuestOrder(asCustomer(fx, who), await accountCheckout(fx, who, item, { qty: 11 }));
    const options = await getCheckoutOptions(sfCall(fx.site), {}, who.id);
    assert.deepEqual(
      [options.maxQtyPerSku, options.captchaMode, options.paymentDeadlineHours],
      [0, 'OFF', 24],
    );
    assert.equal(options.guestCheckoutEnabled, true);
  });

  it('AT-ACC-06/08: "Simpan alamat ini"; alamat penuh tidak menggagalkan pesanan', async () => {
    const fx = await company();
    const who = await account(fx);
    const item = await sku(fx);
    const place = async () => {
      const input = await accountCheckout(fx, who, item, {
        extra: { address: ADDRESS, saveAddress: { label: 'Rumah' } },
      });
      input.shippingMethodId = fx.flat;
      input.expected.shippingAmount = '15000';
      input.expected.total = '40000';
      return placeGuestOrder(asCustomer(fx, who), input);
    };
    assert.equal((await place()).addressSaved, true);
    const saved = await listCustomerAddresses(sfCall(fx.site), who.session);
    assert.deepEqual(
      saved.map((a) => [a.label, a.isDefault]),
      [['Rumah', true]],
    );
    for (let i = 1; i < 10; i += 1) {
      await saveCustomerAddress(sfCall(fx.site), who.session, {
        label: `A${String(i)}`,
        address: ADDRESS,
      });
    }
    const full = await place();
    assert.equal(full.addressSaved, false);
    assert.equal((await listCustomerAddresses(sfCall(fx.site), who.session)).length, 10);
  });

  it('AT-ACC-07: daftar, rincian, batal; milik orang lain dan acak → 404 yang sama', async () => {
    const fx = await company();
    const other = await company();
    const who = await account(fx);
    const stranger = await account(fx);
    const item = await sku(fx);
    const mine = await placeGuestOrder(asCustomer(fx, who), await accountCheckout(fx, who, item));
    const number = mine.orderNumber;
    const list = await listAccountOrders(sfCall(fx.site), who.session, {});
    assert.deepEqual(
      list.orders.map((o) => [o.orderNumber, o.status]),
      [[number, 'PLACED']],
    );
    for (const [site, session, orderNumber] of [
      [fx.site, stranger.session, number],
      [other.site, who.session, number],
      [fx.site, who.session, 'SO-2000-000001'],
    ]) {
      const input = { orderNumber };
      for (const run of [viewAccountOrder, cancelAccountOrder]) {
        await rejectsCode(run(sfCall(site), session, input), 'NOT_FOUND', 'bukan pemilik');
      }
    }
    // Unggah bukti dari akun: sesi dan nomor order menggantikan token.
    const upload = (site, session, orderNumber) =>
      uploadAccountProof(
        { pool, site, correlationId: randomUUID(), store: new MemoryObjectStore() },
        session,
        {
          orderNumber,
          idempotencyKey: randomUUID(),
          readBody: async () =>
            Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]),
        },
      );
    await rejectsCode(upload(fx.site, stranger.session, number), 'NOT_FOUND', 'bukti orang lain');
    await rejectsCode(upload(other.site, who.session, number), 'NOT_FOUND', 'bukti toko lain');
    assert.equal((await upload(fx.site, who.session, number)).paymentStatus, 'UNDER_REVIEW');

    // Tetap terbuka walau token dicabut staf.
    await q(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [mine.orderId]);
    const view = await viewAccountOrder(sfCall(fx.site), who.session, { orderNumber: number });
    assert.equal(view.canCancel, true);
    assert.match(view.customer.email, /\*\*\*/);
    const cancelled = await cancelAccountOrder(sfCall(fx.site), who.session, {
      orderNumber: number,
    });
    assert.equal(cancelled.orderStatus, 'CANCELLED');
  });

  it('AT-ACC-07: klaim hanya email sama, belum diklaim, token belum dicabut; sekali', async () => {
    const fx = await company();
    const who = await account(fx);
    const stranger = await account(fx);
    const item = await sku(fx);
    const guest = async () => {
      const input = checkoutInput(await cartWith(fx, [[item, 1]]), [
        { skuId: item, qty: 1, unitPrice: '25000' },
      ]);
      input.shippingMethodId = fx.pickup;
      input.customer.email = who.email;
      return placeGuestOrder(coCall(fx.site), input);
    };
    const keep = await guest();
    const revoked = await guest();
    await q(`UPDATE orders SET access_token_hash = NULL WHERE id = $1`, [revoked.orderId]);
    const offered = await listClaimableOrders(sfCall(fx.site), who.session);
    assert.deepEqual(
      offered.map((o) => o.orderNumber),
      [keep.orderNumber],
    );
    const numbers = { orderNumbers: [keep.orderNumber, revoked.orderNumber] };
    assert.equal((await claimOrders(sfCall(fx.site), stranger.session, numbers)).claimed, 0);
    const both = await Promise.all([
      claimOrders(sfCall(fx.site), who.session, numbers),
      claimOrders(sfCall(fx.site), who.session, numbers),
    ]);
    assert.equal(both[0].claimed + both[1].claimed, 1);
    const { rows } = await q(
      `SELECT actor_type, actor_id FROM audit_logs
        WHERE action = 'customer.order.claimed' AND resource_id = $1`,
      [keep.orderId],
    );
    assert.deepEqual(rows, [{ actor_type: 'CUSTOMER', actor_id: who.id }]);
    // Token lama tetap berfungsi.
    const byToken = await viewGuestOrder(sfCall(fx.site), { orderToken: keep.orderToken });
    assert.equal(byToken.orderNumber, keep.orderNumber);
    await assert.rejects(
      q(`UPDATE orders SET account_linked_at = NULL WHERE id = $1`, [keep.orderId]),
    );
  });
});
