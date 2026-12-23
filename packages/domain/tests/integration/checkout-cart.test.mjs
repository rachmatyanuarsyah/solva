/**
 * R1a S4a — cart, metode kirim, rekening transfer, parameter checkout, batas laju
 * (kontrak docs/contracts/r1a/09-kontrak-checkout.md §2.2, §2.3, §2.8, §3, §4.4; ADR-0046).
 *
 *   AT-CHK-01 [K] (cart) Token cart storefront A tidak terbaca/terubah lewat storefront B
 *                 (company lain) atau storefront lain company yang sama; SKU company lain
 *                 ditolak.
 *   AT-CHK-C1c    Dua setLine paralel pada cart 49 baris: satu lolos, total 50.
 *   AT-CHK-C1     cart.setLine: token baru, qty 0 menghapus, upsert, qty 1–999 bulat, SKU
 *                 tidak dapat dijual ditolak, 50 baris, cart kedaluwarsa/CONVERTED → token
 *                 baru; cart.get: harga terkini, baris tidak dapat dijual ditandai, tanpa
 *                 cost/stok; pembersihan oportunistik.
 *   AT-CHK-06     (admin) Metode kirim: PICKUP wajib catatan tanpa tarif, FLAT_RATE wajib tarif
 *                 rupiah bulat; kode unik per storefront; ubah tarif/status; tipe tidak
 *                 berubah; daftar checkout hanya ACTIVE milik storefront.
 *   AT-CHK-07     (rekening) Tanda transfer hanya BANK ACTIVE lengkap; nonaktif mengosongkan
 *                 tanda; listTransferAccounts hanya rekening bertanda company konteks.
 *   AT-CHK-10     (metode kirim) list butuh storefront.read, ubah butuh storefront.manage;
 *                 metode company lain → NOT_FOUND.
 *   AT-CHK-P1     readCheckoutParameters: default, baris storefront (scope STOREFRONT) dan
 *                 company (scope COMPANY), nilai tersimpan tidak sah diabaikan, batas waktu =
 *                 min(storefront, company).
 *   AT-CHK-R1     Bucket ADR-0046: angka sesuai ADR, bucket terpisah per kunci, sapuan bucket
 *                 kedaluwarsa.
 *
 * Data sintetis. Prasyarat: migration 0001…0016, role app_rw.
 */
/* global process */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  DEFAULT_RATE_LIMITS,
  createInMemoryRateLimiter,
  createShippingMethod,
  ensureCompanyWarehouses,
  getCart,
  getCheckoutShippingMethod,
  hashCartToken,
  listCheckoutShippingMethods,
  listShippingMethods,
  listTransferAccounts,
  readCheckoutParameters,
  seedRegistry,
  setCartLine,
  updateCashBankAccount,
  updateShippingMethod,
  withStorefrontContext,
} from '../../dist/index.js';

const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
const APP_URL = process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';

const ACTOR = randomUUID();
let admin;
let pool;
let A; // company A, storefront 1 + 2
let B; // tenant lain

async function q(sql, params) {
  return admin.query(sql, params);
}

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

async function tenant() {
  const id = randomUUID();
  const plan = randomUUID();
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'CHK')`, [
    plan,
    `CHK-${plan.slice(0, 8)}`,
  ]);
  await q(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [id, `chk-${id.slice(0, 8)}`, plan],
  );
  return id;
}

async function company(tenantId, key) {
  const co = randomUUID();
  const channel = randomUUID();
  const channel2 = randomUUID();
  const sf = randomUUID();
  const sf2 = randomUUID();
  const uom = randomUUID();
  await q(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [co, tenantId, `PT ${key}`, ACTOR],
  );
  for (const [ch, code] of [
    [channel, 'WEBSITE'],
    [channel2, 'MANUAL'],
  ]) {
    await q(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, $4, $5)`,
      [ch, tenantId, co, code, ACTOR],
    );
  }
  // Storefront kedua di channel MANUAL = storefront internal order manual (migration 0020).
  for (const [s, ch, kind] of [
    [sf, channel, 'PUBLIC'],
    [sf2, channel2, 'MANUAL_ORDER'],
  ]) {
    await q(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [s, tenantId, co, ch, `Toko ${key}`, kind, ACTOR],
    );
  }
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
  const site = {
    tenantId,
    companyId: co,
    storefrontId: sf,
    channelId: channel,
    isPrimaryHost: true,
  };
  const site2 = {
    tenantId,
    companyId: co,
    storefrontId: sf2,
    channelId: channel2,
    isPrimaryHost: true,
  };
  return { tenantId, co, channel, sf, sf2, uom, warehouse, site, site2 };
}

async function sku(fx, { price = '25000', status = 'ACTIVE', track = false } = {}) {
  const product = randomUUID();
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, 'ACTIVE', $5)`,
    [product, fx.tenantId, fx.co, `kopi-${product.slice(0, 8)}`, ACTOR],
  );
  const id = randomUUID();
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
        base_price, track_inventory, status, created_by)
     VALUES ($1, $2, $3, $4, $5, 'Kopi 250g', $6, $7, $8, $9, $10)`,
    [id, fx.tenantId, fx.co, product, `S-${id.slice(0, 8)}`, fx.uom, price, track, status, ACTOR],
  );
  return id;
}

const sfCall = (site) => ({ pool, site, correlationId: randomUUID() });

function staffCall(fx, permissions = ['storefront.read@COMPANY', 'storefront.manage@COMPANY']) {
  return {
    pool,
    ctx: {
      correlationId: randomUUID(),
      audience: 'STAFF',
      userId: ACTOR,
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

before(async () => {
  admin = new Pool({ connectionString: ADMIN_URL, max: 2 });
  pool = new Pool({ connectionString: APP_URL, max: 4 });
  const c = await admin.connect();
  try {
    await seedRegistry(c);
  } finally {
    c.release();
  }
  A = await company(await tenant(), 'A');
  B = await company(await tenant(), 'B');
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

describe('S4a cart', () => {
  it('AT-CHK-C1: setLine/get — token, upsert, hapus, validasi, harga terkini', async () => {
    const s1 = await sku(A, { price: '25000' });
    const s2 = await sku(A, { price: '10000.5' });
    const first = await setCartLine(sfCall(A.site), { skuId: s1, qty: 2 });
    assert.match(first.cartToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(first.cart.lines.length, 1);
    assert.equal(first.cart.lines[0].unitPrice, '25000.0000');
    assert.equal(first.cart.lines[0].lineTotal, '50000.0000');
    assert.equal(first.cart.lines[0].availability, 'IN_STOCK');
    const token = first.cartToken;
    // Token tersimpan sebagai hash, tidak mentah.
    const { rows: stored } = await q(`SELECT token_hash FROM carts WHERE token_hash = $1`, [
      hashCartToken(token),
    ]);
    assert.equal(stored.length, 1);

    const second = await setCartLine(sfCall(A.site), { cartToken: token, skuId: s2, qty: 3 });
    assert.equal(second.cartToken, token, 'token tetap');
    assert.equal(second.cart.subtotal, '80001.5000');
    const upd = await setCartLine(sfCall(A.site), { cartToken: token, skuId: s1, qty: 5 });
    assert.equal(upd.cart.lines.find((l) => l.skuId === s1).qty, 5);
    const del = await setCartLine(sfCall(A.site), { cartToken: token, skuId: s2, qty: 0 });
    assert.deepEqual(
      del.cart.lines.map((l) => l.skuId),
      [s1],
    );
    // Tanpa cost/stok di keluaran.
    const json = JSON.stringify(await getCart(sfCall(A.site), { cartToken: token }));
    assert.doesNotMatch(json, /cost|onHand|quantity/i);

    // Harga berubah → cart.get memakai harga baru (cart tidak menyimpan harga).
    await q(`UPDATE skus SET base_price = 30000 WHERE id = $1`, [s1]);
    const fresh = await getCart(sfCall(A.site), { cartToken: token });
    assert.equal(fresh.lines[0].unitPrice, '30000.0000');
    // SKU tidak lagi dapat dijual: tetap tampil, ditandai, tidak masuk subtotal.
    await q(`UPDATE skus SET status = 'INACTIVE' WHERE id = $1`, [s1]);
    const dead = await getCart(sfCall(A.site), { cartToken: token });
    assert.equal(dead.lines[0].sellable, false);
    assert.equal(dead.lines[0].unitPrice, null);
    assert.equal(dead.hasUnsellable, true);
    assert.equal(dead.subtotal, '0.0000');
    // Menambah SKU tidak dapat dijual ditolak; menghapusnya tetap boleh.
    await rejectsCode(
      setCartLine(sfCall(A.site), { cartToken: token, skuId: s1, qty: 1 }),
      'VALIDATION_FAILED',
      'SKU nonaktif',
    );
    await setCartLine(sfCall(A.site), { cartToken: token, skuId: s1, qty: 0 });

    for (const qty of [-1, 1000, 1.5, '2', null]) {
      await rejectsCode(
        setCartLine(sfCall(A.site), { cartToken: token, skuId: s2, qty }),
        'VALIDATION_FAILED',
        `qty ${String(qty)}`,
      );
    }
    await rejectsCode(
      setCartLine(sfCall(A.site), { skuId: 'bukan-uuid', qty: 1 }),
      'VALIDATION_FAILED',
      'skuId',
    );
    // qty 0 tanpa cart: tidak membuat apa pun.
    const none = await setCartLine(sfCall(A.site), { skuId: s2, qty: 0 });
    assert.equal(none.cartToken, null);
    // Token salah bentuk/tidak dikenal → cart kosong / cart baru.
    assert.deepEqual((await getCart(sfCall(A.site), { cartToken: 'x' })).lines, []);
    const unknown = await setCartLine(sfCall(A.site), {
      cartToken: 'A'.repeat(43),
      skuId: s2,
      qty: 1,
    });
    assert.notEqual(unknown.cartToken, 'A'.repeat(43));
  });

  it('AT-CHK-01 [K]: token dan SKU tidak menyeberang company/storefront', async () => {
    const sA = await sku(A);
    const sB = await sku(B);
    const { cartToken } = await setCartLine(sfCall(A.site), { skuId: sA, qty: 1 });
    // Token A lewat host company B: cart kosong; setLine membuat cart baru di B.
    assert.deepEqual((await getCart(sfCall(B.site), { cartToken })).lines, []);
    const atB = await setCartLine(sfCall(B.site), { cartToken, skuId: sB, qty: 1 });
    assert.notEqual(atB.cartToken, cartToken);
    // Token A lewat storefront lain company yang sama: juga tidak terbaca.
    assert.deepEqual((await getCart(sfCall(A.site2), { cartToken })).lines, []);
    // SKU company B lewat storefront A ditolak (tersembunyi RLS).
    await rejectsCode(
      setCartLine(sfCall(A.site), { cartToken, skuId: sB, qty: 1 }),
      'VALIDATION_FAILED',
      'SKU company lain',
    );
    // Cart A tidak berubah.
    const again = await getCart(sfCall(A.site), { cartToken });
    assert.deepEqual(
      again.lines.map((l) => [l.skuId, l.qty]),
      [[sA, 1]],
    );
  });

  it('AT-CHK-C1b: 50 baris; cart kedaluwarsa/CONVERTED → cart baru; pembersihan', async () => {
    const skus = [];
    for (let i = 0; i < 51; i += 1) skus.push(await sku(A, { price: '1000' }));
    let token = null;
    for (const s of skus.slice(0, 50)) {
      ({ cartToken: token } = await setCartLine(sfCall(A.site), {
        ...(token === null ? {} : { cartToken: token }),
        skuId: s,
        qty: 1,
      }));
    }
    await rejectsCode(
      setCartLine(sfCall(A.site), { cartToken: token, skuId: skus[50], qty: 1 }),
      'VALIDATION_FAILED',
      'baris ke-51',
    );
    // Upsert SKU yang ada tetap boleh.
    const up = await setCartLine(sfCall(A.site), { cartToken: token, skuId: skus[0], qty: 9 });
    assert.equal(up.cart.lines.length, 50);

    await q(`UPDATE carts SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`, [
      hashCartToken(token),
    ]);
    assert.deepEqual((await getCart(sfCall(A.site), { cartToken: token })).lines, []);
    const renewed = await setCartLine(sfCall(A.site), { cartToken: token, skuId: skus[0], qty: 1 });
    assert.notEqual(renewed.cartToken, token, 'cart kedaluwarsa → token baru');
    // Cart kedaluwarsa dihapus saat cart baru dibuat (pembersihan oportunistik).
    const { rows: gone } = await q(`SELECT 1 FROM carts WHERE token_hash = $1`, [
      hashCartToken(token),
    ]);
    assert.equal(gone.length, 0);

    await q(
      `UPDATE carts SET status = 'CONVERTED', converted_at = now() - interval '31 days'
        WHERE token_hash = $1`,
      [hashCartToken(renewed.cartToken)],
    );
    const after = await setCartLine(sfCall(A.site), {
      cartToken: renewed.cartToken,
      skuId: skus[1],
      qty: 1,
    });
    assert.notEqual(after.cartToken, renewed.cartToken, 'cart CONVERTED → token baru');

    // Cart CONVERTED > 30 hari (masih berbaris) ikut dibersihkan saat cart baru dibuat.
    const { rows: oldConv } = await q(`SELECT 1 FROM carts WHERE token_hash = $1`, [
      hashCartToken(renewed.cartToken),
    ]);
    assert.equal(oldConv.length, 0, 'cart CONVERTED lama terhapus beserta barisnya');
  });

  it('AT-CHK-C1c: dua setLine paralel di cart 49 baris → satu lolos, total 50', async () => {
    const skus = [];
    for (let i = 0; i < 51; i += 1) skus.push(await sku(A, { price: '1000' }));
    let token = null;
    for (const s of skus.slice(0, 49)) {
      ({ cartToken: token } = await setCartLine(sfCall(A.site), {
        ...(token === null ? {} : { cartToken: token }),
        skuId: s,
        qty: 1,
      }));
    }
    const results = await Promise.allSettled([
      setCartLine(sfCall(A.site), { cartToken: token, skuId: skus[49], qty: 1 }),
      setCartLine(sfCall(A.site), { cartToken: token, skuId: skus[50], qty: 1 }),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.find((r) => r.status === 'rejected');
    assert.equal(rejected.reason.code, 'VALIDATION_FAILED');
    assert.equal((await getCart(sfCall(A.site), { cartToken: token })).lines.length, 50);
  });
});

describe('S4a metode kirim', () => {
  it('AT-CHK-06/10: admin metode kirim + daftar checkout', async () => {
    const pickup = await createShippingMethod(staffCall(A), {
      storefrontId: A.sf,
      code: 'AMBIL',
      name: 'Ambil di toko',
      methodType: 'PICKUP',
      pickupNote: 'Jl. Contoh 1, Bandung',
      idempotencyKey: randomUUID(),
    });
    assert.equal(pickup.flatFee, null);
    const flat = await createShippingMethod(staffCall(A), {
      storefrontId: A.sf,
      code: 'KURIR',
      name: 'Kurir kota',
      methodType: 'FLAT_RATE',
      flatFee: '15000',
      sortOrder: 1,
      idempotencyKey: randomUUID(),
    });
    assert.equal(flat.flatFee, '15000.0000');
    for (const [bad, field] of [
      [{ methodType: 'PICKUP', pickupNote: ' ' }, 'pickupNote'],
      [{ methodType: 'PICKUP', pickupNote: 'x', flatFee: '1000' }, 'flatFee'],
      [{ methodType: 'FLAT_RATE' }, 'flatFee'],
      [{ methodType: 'FLAT_RATE', flatFee: '1500.5' }, 'flatFee'],
      [{ methodType: 'FLAT_RATE', flatFee: '-1' }, 'flatFee'],
      [{ methodType: 'COD' }, 'methodType'],
    ]) {
      await assert.rejects(
        createShippingMethod(staffCall(A), {
          storefrontId: A.sf,
          code: 'X1',
          name: 'X',
          ...bad,
          idempotencyKey: randomUUID(),
        }),
        (e) => e.code === 'VALIDATION_FAILED' && field in e.details.fieldErrors,
      );
    }
    await rejectsCode(
      createShippingMethod(staffCall(A), {
        storefrontId: A.sf,
        code: 'AMBIL',
        name: 'Ganda',
        methodType: 'PICKUP',
        pickupNote: 'x',
        idempotencyKey: randomUUID(),
      }),
      'CONFLICT',
      'kode ganda per storefront',
    );
    // Kode sama di storefront lain company yang sama boleh.
    await createShippingMethod(staffCall(A), {
      storefrontId: A.sf2,
      code: 'AMBIL',
      name: 'Ambil',
      methodType: 'PICKUP',
      pickupNote: 'Gudang',
      idempotencyKey: randomUUID(),
    });
    await rejectsCode(
      createShippingMethod(staffCall(A), {
        storefrontId: B.sf,
        code: 'AMBIL',
        name: 'Bajak',
        methodType: 'PICKUP',
        pickupNote: 'x',
        idempotencyKey: randomUUID(),
      }),
      'NOT_FOUND',
      'storefront company lain',
    );

    const upd = await updateShippingMethod(staffCall(A), {
      shippingMethodId: flat.id,
      flatFee: '20000',
      expectedUpdatedAt: flat.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(upd.flatFee, '20000.0000');
    await rejectsCode(
      updateShippingMethod(staffCall(A), {
        shippingMethodId: flat.id,
        name: 'Basi',
        expectedUpdatedAt: flat.updatedAt,
        idempotencyKey: randomUUID(),
      }),
      'CONFLICT',
      'versi basi',
    );
    await rejectsCode(
      updateShippingMethod(staffCall(A), {
        shippingMethodId: pickup.id,
        flatFee: '1000',
        expectedUpdatedAt: pickup.updatedAt,
        idempotencyKey: randomUUID(),
      }),
      'VALIDATION_FAILED',
      'tarif untuk PICKUP',
    );
    const inactive = await updateShippingMethod(staffCall(A), {
      shippingMethodId: pickup.id,
      status: 'INACTIVE',
      expectedUpdatedAt: pickup.updatedAt,
      idempotencyKey: randomUUID(),
    });
    assert.equal(inactive.status, 'INACTIVE');

    // Daftar checkout: hanya ACTIVE milik storefront; ongkir PICKUP 0, FLAT_RATE wajib alamat.
    const listed = await withStorefrontContext(pool, A.site, randomUUID(), (tx) =>
      listCheckoutShippingMethods(tx, A.sf),
    );
    assert.deepEqual(
      listed.map((m) => [m.code, m.fee, m.requiresAddress]),
      [['KURIR', '20000.0000', true]],
    );
    const foreign = await withStorefrontContext(pool, B.site, randomUUID(), (tx) =>
      getCheckoutShippingMethod(tx, { storefrontId: A.sf, shippingMethodId: flat.id }),
    );
    assert.equal(foreign, null, 'metode company lain tidak terlihat');
    const malformed = await withStorefrontContext(pool, A.site, randomUUID(), (tx) =>
      getCheckoutShippingMethod(tx, { storefrontId: A.sf, shippingMethodId: 'bukan-uuid' }),
    );
    assert.equal(malformed, null, 'id salah bentuk → null, bukan error SQL');

    // Permission dan isolasi.
    await rejectsCode(
      listShippingMethods(staffCall(A, []), {}),
      'FORBIDDEN',
      'tanpa storefront.read',
    );
    await rejectsCode(
      createShippingMethod(staffCall(A, ['storefront.read@COMPANY']), {
        storefrontId: A.sf,
        code: 'Y1',
        name: 'Y',
        methodType: 'PICKUP',
        pickupNote: 'x',
        idempotencyKey: randomUUID(),
      }),
      'FORBIDDEN',
      'tanpa storefront.manage',
    );
    const own = await listShippingMethods(staffCall(A, ['storefront.read@COMPANY']), {
      storefrontId: A.sf,
    });
    assert.equal(own.length, 2);
    await rejectsCode(
      updateShippingMethod(staffCall(B), {
        shippingMethodId: flat.id,
        name: 'Bajak',
        expectedUpdatedAt: upd.updatedAt,
        idempotencyKey: randomUUID(),
      }),
      'NOT_FOUND',
      'metode company lain',
    );
  });
});

describe('S4a rekening transfer', () => {
  it('AT-CHK-07: tanda transfer, nonaktif mengosongkan, daftar per company', async () => {
    const MANAGE = ['accounting.read@COMPANY', 'accounting.mapping.manage@COMPANY'];
    const bank = randomUUID();
    await q(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
          account_number, created_by)
       VALUES ($1, $2, $3, 'BANK-T', 'BANK', 'Bank T', 'Bank Contoh', '1234567890', $4)`,
      [bank, A.tenantId, A.co, ACTOR],
    );
    const { rows } = await q(`SELECT updated_at FROM cash_bank_accounts WHERE id = $1`, [bank]);
    let version = rows[0].updated_at.toISOString();
    await assert.rejects(
      updateCashBankAccount(staffCall(A, MANAGE), {
        cashBankAccountId: bank,
        showForTransfer: true,
        expectedUpdatedAt: version,
        idempotencyKey: randomUUID(),
      }),
      (e) => e.code === 'VALIDATION_FAILED' && 'showForTransfer' in e.details.fieldErrors,
    );
    const shown = await updateCashBankAccount(staffCall(A, MANAGE), {
      cashBankAccountId: bank,
      accountHolder: 'PT A',
      showForTransfer: true,
      expectedUpdatedAt: version,
      idempotencyKey: randomUUID(),
    });
    assert.equal(shown.showForTransfer, true);
    assert.equal(shown.accountHolder, 'PT A');
    const listA = await withStorefrontContext(pool, A.site, randomUUID(), (tx) =>
      listTransferAccounts(tx),
    );
    assert.deepEqual(listA, [
      { bankName: 'Bank Contoh', accountNumber: '1234567890', accountHolder: 'PT A' },
    ]);
    const listB = await withStorefrontContext(pool, B.site, randomUUID(), (tx) =>
      listTransferAccounts(tx),
    );
    assert.deepEqual(listB, [], 'rekening company lain tidak terlihat');

    version = shown.updatedAt;
    await assert.rejects(
      updateCashBankAccount(staffCall(A, MANAGE), {
        cashBankAccountId: bank,
        status: 'INACTIVE',
        showForTransfer: true,
        expectedUpdatedAt: version,
        idempotencyKey: randomUUID(),
      }),
      (e) => e.code === 'VALIDATION_FAILED' && 'showForTransfer' in e.details.fieldErrors,
    );
    const cash = randomUUID();
    await q(
      `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, created_by)
       VALUES ($1, $2, $3, 'KAS-T', 'CASH', 'Kas', $4)`,
      [cash, A.tenantId, A.co, ACTOR],
    );
    const { rows: cashRows } = await q(`SELECT updated_at FROM cash_bank_accounts WHERE id = $1`, [
      cash,
    ]);
    await assert.rejects(
      updateCashBankAccount(staffCall(A, MANAGE), {
        cashBankAccountId: cash,
        accountHolder: 'X',
        expectedUpdatedAt: cashRows[0].updated_at.toISOString(),
        idempotencyKey: randomUUID(),
      }),
      (e) =>
        e.code === 'VALIDATION_FAILED' &&
        'accountHolder' in e.details.fieldErrors &&
        !('bankName' in e.details.fieldErrors),
    );
    const off = await updateCashBankAccount(staffCall(A, MANAGE), {
      cashBankAccountId: bank,
      status: 'INACTIVE',
      expectedUpdatedAt: version,
      idempotencyKey: randomUUID(),
    });
    assert.equal(off.status, 'INACTIVE');
    assert.equal(off.showForTransfer, false, 'nonaktif mengosongkan tanda');
  });
});

describe('S4a parameter checkout', () => {
  it('AT-CHK-P1: default, nilai storefront/company, nilai tidak sah diabaikan, min deadline', async () => {
    const read = (site) =>
      withStorefrontContext(pool, site, randomUUID(), (tx) =>
        readCheckoutParameters(tx, site.storefrontId),
      );
    assert.deepEqual(await read(A.site), {
      guestEnabled: true,
      maxUnpaidOrders: 2,
      maxUnpaidOrdersPerIp: 5,
      paymentDeadlineHours: 6,
      maxQtyPerSku: 10,
      captcha: 'ADAPTIVE',
      pricesIncludeTax: true,
    });
    const put = (storefrontId, k, v) =>
      q(
        `INSERT INTO config_parameters (id, tenant_id, company_id, storefront_id, parameter_key,
            value, version, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 1, $7)`,
        [randomUUID(), A.tenantId, A.co, storefrontId, k, JSON.stringify(v), ACTOR],
      );
    await put(A.sf, 'checkout.guest.max_qty_per_sku', 4);
    await put(A.sf, 'checkout.guest.max_unpaid_orders', 99); // di luar 1–10 → diabaikan
    await put(A.sf, 'checkout.guest.payment_deadline_hours', 12);
    await put(null, 'payments.manual_transfer.deadline_hours', 8);
    const a1 = await read(A.site);
    assert.equal(a1.maxQtyPerSku, 4, 'nilai storefront');
    assert.equal(a1.maxUnpaidOrders, 2, 'nilai tidak sah → default');
    assert.equal(a1.paymentDeadlineHours, 8, 'min(storefront 12, company 8)');
    const a2 = await read(A.site2);
    assert.equal(a2.maxQtyPerSku, 10, 'storefront lain memakai default');
    assert.equal(a2.paymentDeadlineHours, 6, 'min(default 6, company 8)');
    assert.equal((await read(B.site)).maxQtyPerSku, 10, 'company lain memakai default');
  });
});

describe('S4a batas laju', () => {
  it('AT-CHK-R1: bucket ADR-0046 dan sapuan', () => {
    assert.deepEqual(DEFAULT_RATE_LIMITS['storefront.cart.ip'], {
      maxAttempts: 300,
      windowSeconds: 300,
    });
    assert.deepEqual(DEFAULT_RATE_LIMITS['storefront.cart.token'], {
      maxAttempts: 120,
      windowSeconds: 300,
    });
    assert.deepEqual(DEFAULT_RATE_LIMITS['storefront.checkout.ip'], {
      maxAttempts: 20,
      windowSeconds: 600,
    });
    const limiter = createInMemoryRateLimiter();
    const t0 = 1_000_000;
    for (let i = 0; i < 20; i += 1) {
      assert.equal(limiter.check('storefront.checkout.ip', '203.0.113.1', t0).allowed, true);
    }
    const blocked = limiter.check('storefront.checkout.ip', '203.0.113.1', t0);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 600);
    assert.equal(
      limiter.check('storefront.checkout.ip', '203.0.113.2', t0).allowed,
      true,
      'IP lain',
    );
    assert.equal(
      limiter.check('storefront.cart.ip', '203.0.113.1', t0).allowed,
      true,
      'bucket lain',
    );
    // Setelah jendela lewat (dan sapuan), bucket mulai lagi.
    for (let i = 0; i < 1000; i += 1)
      limiter.check('storefront.cart.token', `t-${i}`, t0 + 601_000);
    assert.equal(
      limiter.check('storefront.checkout.ip', '203.0.113.1', t0 + 601_000).allowed,
      true,
    );
  });
});
