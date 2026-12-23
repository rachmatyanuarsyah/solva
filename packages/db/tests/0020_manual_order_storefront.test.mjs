/**
 * R1a S5c — migration 0020 (storefront internal order manual, verifikasi oleh pengunggah).
 * Kontrak: docs/contracts/r1a/10-kontrak-pembayaran.md §7.3. DEC-R1A-34–36.
 *
 *   (migrasi)  Migrator tanpa superuser/BYPASSRLS ditolak; run kedua idempotent; setiap company
 *              mendapat tepat satu storefront MANUAL_ORDER di channel MANUAL (channel MANUAL
 *              yang sudah ada dipakai ulang).
 *   AT-PAY-15  (lapisan DB) Storefront MANUAL_ORDER: satu per company; ⇔ channel MANUAL; kind
 *              tetap; tanpa domain (insert/pindah domain ditolak).
 *   DEC-R1A-36 Bukti diterima oleh pengunggahnya sendiri wajib alasan 10–500 karakter; alasan
 *              hanya untuk keadaan itu; grant UPDATE kolom app_rw.
 *
 * Database sekali pakai; data sintetis.
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/solva \
 *     node --test tests/0020_manual_order_storefront.test.mjs
 */
import process from 'node:process';
import console from 'node:console';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const { Client } = pg;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL wajib di-set');
  process.exit(2);
}

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const FILE = '0020_manual_order_storefront.sql';
const DB_MAIN = `solva_mos_${process.pid}`;
const ACTOR = randomUUID();
const PLAN = randomUUID();

let admin;
let db;
let dbUrl;
/** Fixture per company. */
const F = {};
let orderSeq = 0;

function migrationSql(file) {
  return readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');
}

const hash = () => randomBytes(32);

/** Jalankan fn di savepoint; kembalikan error constraint yang diharapkan. */
async function rejects(fn, constraint, label) {
  await db.query('SAVEPOINT t');
  try {
    await fn();
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.constraint, constraint, `${label}: ${e.message}`);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${label}: diharapkan ditolak ${constraint}`);
}

/** Jalankan fn sebagai superuser di transaksi yang di-ROLLBACK. */
async function inTx(fn) {
  await db.query('BEGIN');
  try {
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function seedTenant(key) {
  const tenant = randomUUID();
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [tenant, `chk-${key}-${tenant.slice(0, 6)}`, PLAN],
  );
  return tenant;
}

async function seedCompany(key, tenant) {
  const f = {
    tenant,
    co: randomUUID(),
    channel: randomUUID(),
    channel2: randomUUID(),
    storefront: randomUUID(),
    storefront2: randomUUID(),
    uom: randomUUID(),
    product: randomUUID(),
    sku: randomUUID(),
    skuNoStock: randomUUID(),
    wh: randomUUID(),
    loc: randomUUID(),
    pickup: randomUUID(),
    flat: randomUUID(),
    pickup2: randomUUID(),
    customer: randomUUID(),
    priceList: randomUUID(),
    priceItem: randomUUID(),
  };
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, $3, $3, 'ACTIVE', $4)`,
    [f.co, tenant, `PT CHK ${key}`, ACTOR],
  );
  for (const [ch, code] of [
    [f.channel, 'WEBSITE'],
    [f.channel2, 'MANUAL'],
  ]) {
    await db.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
       VALUES ($1, $2, $3, $4, $4, $5)`,
      [ch, tenant, f.co, code, ACTOR],
    );
  }
  for (const [sf, ch] of [
    [f.storefront, f.channel],
    [f.storefront2, f.channel2],
  ]) {
    await db.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [sf, tenant, f.co, ch, `Toko ${key}`, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'PCS', 'PCS', $4)`,
    [f.uom, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, $5)`,
    [f.product, tenant, f.co, `kopi-${key.toLowerCase()}`, ACTOR],
  );
  for (const [s, track] of [
    [f.sku, true],
    [f.skuNoStock, false],
  ]) {
    await db.query(
      `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id,
          base_price, track_inventory, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6, 25000, $7, $8)`,
      [s, tenant, f.co, f.product, `SKU-${s.slice(0, 8)}`, f.uom, track, ACTOR],
    );
  }
  await db.query(
    `INSERT INTO price_lists (id, tenant_id, company_id, channel_id, name, status, activated_at, created_by)
     VALUES ($1, $2, $3, $4, 'PL', 'ACTIVE', now(), $5)`,
    [f.priceList, tenant, f.co, f.channel, ACTOR],
  );
  await db.query(
    `INSERT INTO price_list_items (id, tenant_id, company_id, price_list_id, sku_id, price,
        effective_from, created_by)
     VALUES ($1, $2, $3, $4, $5, 20000, now() - interval '1 day', $6)`,
    [f.priceItem, tenant, f.co, f.priceList, f.sku, ACTOR],
  );
  await db.query('BEGIN');
  await db.query(
    `INSERT INTO warehouses (id, tenant_id, company_id, code, name, warehouse_type, is_sellable,
        is_default, created_by)
     VALUES ($1, $2, $3, 'W1', 'W1', 'PHYSICAL', true, true, $4)`,
    [f.wh, tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO warehouse_locations (id, tenant_id, company_id, warehouse_id, code, name,
        is_default, is_system, created_by)
     VALUES ($1, $2, $3, $4, 'MAIN', 'MAIN', true, false, $5)`,
    [f.loc, tenant, f.co, f.wh, ACTOR],
  );
  await db.query('COMMIT');
  return f;
}

/** Fixture yang butuh tabel 0016. */
async function seedCheckout(f) {
  await db.query(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'PICKUP', 'Ambil sendiri', 'PICKUP', 'Jl. Contoh 1', $5),
            ($6, $2, $3, $7, 'PICKUP', 'Ambil sendiri', 'PICKUP', 'Jl. Contoh 2', $5)`,
    [f.pickup, f.tenant, f.co, f.storefront, ACTOR, f.pickup2, f.storefront2],
  );
  await db.query(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name,
        method_type, flat_fee, created_by)
     VALUES ($1, $2, $3, $4, 'FLAT', 'Kurir', 'FLAT_RATE', 15000, $5)`,
    [f.flat, f.tenant, f.co, f.storefront, ACTOR],
  );
  await db.query(
    `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name, phone)
     VALUES ($1, $2, $3, $4, $4, 'Budi Contoh', '+6281234567890')`,
    [f.customer, f.tenant, f.co, `budi-${f.co.slice(0, 6)}@contoh.test`],
  );
}

/** Insert order PLACED (default: PICKUP, harga belum termasuk pajak). */
async function insertOrder(f, over = {}) {
  orderSeq += 1;
  const o = {
    id: randomUUID(),
    storefront: f.storefront,
    channel: f.channel,
    customer: f.customer,
    shipping: f.pickup,
    subtotal: '40000',
    tax: '0',
    includeTax: false,
    shippingAmount: '0',
    total: '40000',
    actorType: 'CUSTOMER',
    createdBy: null,
    emailHash: hash(),
    deviceHash: hash(),
    ipHash: hash(),
    token: hash(),
    number: `SO-2026-${String(orderSeq).padStart(6, '0')}`,
    currency: 'IDR',
    ...over,
  };
  await db.query(
    `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
        customer_account_id, shipping_method_id, status, placed_at, payment_deadline_at,
        subtotal_amount, tax_amount, prices_include_tax, shipping_amount, total_amount,
        checkout_email_hash, checkout_device_hash, checkout_ip_hash, access_token_hash,
        snapshot, created_actor_type, created_by, currency)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PLACED', now(), now() + interval '6 hours',
        $9, $10, $11, $12, $13, $14, $15, $16, $17, '{}'::jsonb, $18, $19, $20)`,
    [
      o.id,
      f.tenant,
      f.co,
      o.storefront,
      o.channel,
      o.number,
      o.customer,
      o.shipping,
      o.subtotal,
      o.tax,
      o.includeTax,
      o.shippingAmount,
      o.total,
      o.emailHash,
      o.deviceHash,
      o.ipHash,
      o.token,
      o.actorType,
      o.createdBy,
      o.currency,
    ],
  );
  return o.id;
}

let userA;

async function seedUser(label) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, $3, 'ACTIVE')`,
    [id, `${label}-${id.slice(0, 8)}@contoh.test`, label],
  );
  return id;
}

async function seedBank(f) {
  f.bank = randomUUID();
  await db.query(
    `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
        account_number, created_by)
     VALUES ($1, $2, $3, $4, 'BANK', 'Bank', 'Bank Contoh', '1234567890', $5)`,
    [f.bank, f.tenant, f.co, `BANK-${f.bank.slice(0, 6).toUpperCase()}`, ACTOR],
  );
}

/** Jurnal MANUAL DRAFT sebagai target FK receipt (isi jurnal diuji di 0012/0014). */
async function insertJournal(f) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO journal_entries (id, tenant_id, company_id, entry_type, status, document_date,
        description, correlation_id, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'DRAFT', current_date, 'uji', $4, $5)`,
    [id, f.tenant, f.co, randomUUID(), ACTOR],
  );
  return id;
}

async function insertPayment(f, orderId, amount = '40000') {
  const id = randomUUID();
  await db.query(
    `INSERT INTO payments (id, tenant_id, company_id, order_id, method, amount_due,
        unique_code_mode, deadline_at)
     VALUES ($1, $2, $3, $4, 'MANUAL_TRANSFER', $5, 'NONE', now() + interval '6 hours')`,
    [id, f.tenant, f.co, orderId, amount],
  );
  return id;
}

async function orderWithPayment(f, amount = '40000') {
  const o = await insertOrder(f, { subtotal: amount, total: amount });
  const p = await insertPayment(f, o, amount);
  return { o, p };
}

const sha = () => randomBytes(32).toString('hex');

async function insertProof(f, paymentId, over = {}) {
  const id = over.id ?? randomUUID();
  const key = over.key ?? `proofs/${f.tenant}/${f.co}/${paymentId}/${id}`;
  await db.query(
    `INSERT INTO payment_proofs (id, tenant_id, company_id, payment_id, object_key, sha256,
        content_type, size_bytes, uploaded_by, uploaded_by_user_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      id,
      f.tenant,
      f.co,
      paymentId,
      key,
      over.sha ?? sha(),
      over.contentType ?? 'image/jpeg',
      over.size ?? 1000,
      over.by ?? 'CUSTOMER',
      over.userId ?? null,
      over.status ?? 'SUBMITTED',
    ],
  );
  return id;
}

async function acceptProof(proofId, user = userA) {
  await db.query(
    `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2, reviewed_at = now()
      WHERE id = $1`,
    [proofId, user],
  );
}

async function insertReceipt(f, paymentId, proofId, over = {}) {
  const id = randomUUID();
  await db.query(
    `INSERT INTO payment_receipts (id, tenant_id, company_id, payment_id, proof_id, amount,
        cash_bank_account_id, transfer_date, sender_name, checklist, journal_entry_id,
        recorded_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, current_date, $8, $9::jsonb, $10, $11)`,
    [
      id,
      f.tenant,
      f.co,
      paymentId,
      proofId,
      over.amount ?? '40000',
      over.bank ?? f.bank,
      over.sender ?? 'Budi',
      over.checklist ?? '{"amount": true, "date": true, "account": true, "sender": true}',
      over.journal ?? (await insertJournal(f)),
      over.user ?? userA,
    ],
  );
  return id;
}

/** Payment PENDING → UNDER_REVIEW (no-op bila sudah). */
async function toReview(paymentId) {
  await db.query(
    `UPDATE payments SET status = 'UNDER_REVIEW', under_review_since = now()
      WHERE id = $1 AND status = 'PENDING'`,
    [paymentId],
  );
}

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin.query(`CREATE DATABASE ${DB_MAIN}`);
  const target = new URL(url);
  target.pathname = `/${DB_MAIN}`;
  dbUrl = target.toString();
  db = new Client({ connectionString: dbUrl });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x < '0020')
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'MOS')`, [
    PLAN,
    `MOS-${PLAN.slice(0, 6)}`,
  ]);
  const tA = await seedTenant('a');
  const tB = await seedTenant('b');
  F.A1 = await seedCompany('A1', tA);
  F.B1 = await seedCompany('B1', tB);
  for (const f of [F.A1, F.B1]) {
    await seedCheckout(f);
    await seedBank(f);
    // Fixture 0017 menaruh storefront kedua di channel MANUAL; R1a hanya punya storefront
    // WEBSITE, jadi channel itu dijadikan MARKETPLACE sebelum 0020.
    await db.query(`UPDATE channels SET code = 'MARKETPLACE' WHERE id = $1`, [f.channel2]);
  }
  // A2: channel MANUAL tanpa storefront (dipakai ulang oleh 0020).
  F.A2 = { tenant: tA, co: randomUUID(), manualChannel: randomUUID() };
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT A2', 'A2', 'ACTIVE', $3)`,
    [F.A2.co, tA, ACTOR],
  );
  await db.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'MANUAL', 'Manual', $4)`,
    [F.A2.manualChannel, tA, F.A2.co, ACTOR],
  );
  userA = await seedUser('finance-a');
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

/** Jalankan fn sebagai app_rw dengan konteks, selalu ROLLBACK. */
async function asApp(ctx, fn) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [ctx.co]);
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function manualStorefronts(co) {
  const { rows } = await db.query(
    `SELECT s.id, s.name, s.status, s.kind, ch.code, ch.id AS channel_id
       FROM storefronts s JOIN channels ch ON ch.id = s.channel_id
      WHERE s.company_id = $1 AND s.kind = 'MANUAL_ORDER'`,
    [co],
  );
  return rows;
}

test('migrasi 0020: migrator wajib superuser; idempotent; satu storefront internal per company', async () => {
  const role = `mos_plain_${process.pid}`;
  await db.query(`CREATE ROLE ${role} LOGIN PASSWORD 'x'`);
  await db.query(`GRANT ALL ON SCHEMA public TO ${role}`);
  const plain = new URL(dbUrl);
  plain.username = role;
  plain.password = 'x';
  const pc = new Client({ connectionString: plain.toString() });
  await pc.connect();
  await assert.rejects(pc.query(migrationSql(FILE)), /wajib superuser atau BYPASSRLS/);
  await pc.end();
  await db.query(`DROP OWNED BY ${role}`);
  await db.query(`DROP ROLE ${role}`);

  // Pra-syarat: storefront lama di channel MANUAL → migration berhenti dengan pesan jelas.
  const bad = randomUUID();
  await db.query(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
     VALUES ($1, $2, $3, $4, 'Lama', $5)`,
    [bad, F.A2.tenant, F.A2.co, F.A2.manualChannel, ACTOR],
  );
  await assert.rejects(db.query(migrationSql(FILE)), /storefront di channel MANUAL/);
  await db.query('ROLLBACK');
  await db.query(`DELETE FROM storefronts WHERE id = $1`, [bad]);

  await db.query(migrationSql(FILE));
  await db.query(migrationSql(FILE));
  for (const f of [F.A1, F.A2, F.B1]) {
    const rows = await manualStorefronts(f.co);
    assert.equal(rows.length, 1, `satu storefront internal ${f.co}`);
    assert.equal(rows[0].code, 'MANUAL');
    assert.equal(rows[0].name, 'Order manual');
    assert.equal(rows[0].status, 'ACTIVE');
  }
  // Channel MANUAL A2 yang sudah ada dipakai ulang.
  assert.equal((await manualStorefronts(F.A2.co))[0].channel_id, F.A2.manualChannel);
  const { rows: pub } = await db.query(`SELECT kind FROM storefronts WHERE id = $1`, [
    F.A1.storefront,
  ]);
  assert.equal(pub[0].kind, 'PUBLIC', 'storefront lama tetap PUBLIC');
  const { rows: dom } = await db.query(
    `SELECT count(*)::int AS n FROM storefront_domains d JOIN storefronts s ON s.id = d.storefront_id
      WHERE s.kind = 'MANUAL_ORDER'`,
  );
  assert.equal(dom[0].n, 0, 'tanpa domain');
});

test('AT-PAY-15 (lapisan DB): storefront MANUAL_ORDER — unik, channel MANUAL, kind tetap, tanpa domain', async () => {
  const f = F.A1;
  const manual = (await manualStorefronts(f.co))[0];
  await inTx(async () => {
    await rejects(
      () =>
        db.query(
          `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
           VALUES ($1, $2, $3, $4, 'Dua', 'MANUAL_ORDER', $5)`,
          [randomUUID(), f.tenant, f.co, manual.channel_id, ACTOR],
        ),
      'storefronts_manual_order_uq',
      'satu per company',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
           VALUES ($1, $2, $3, $4, 'Web', 'MANUAL_ORDER', $5)`,
          [randomUUID(), F.B1.tenant, F.B1.co, F.B1.channel, ACTOR],
        ),
      'storefronts_kind_guard',
      'MANUAL_ORDER di channel WEBSITE',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
           VALUES ($1, $2, $3, $4, 'Publik', $5)`,
          [randomUUID(), f.tenant, f.co, manual.channel_id, ACTOR],
        ),
      'storefronts_kind_guard',
      'PUBLIC di channel MANUAL',
    );
    await rejects(
      () => db.query(`UPDATE storefronts SET kind = 'PUBLIC' WHERE id = $1`, [manual.id]),
      'storefronts_kind_guard',
      'kind tetap',
    );
    await rejects(
      () => db.query(`UPDATE storefronts SET kind = 'MANUAL_ORDER' WHERE id = $1`, [f.storefront]),
      'storefronts_kind_guard',
      'PUBLIC tidak menjadi MANUAL_ORDER',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain,
              domain_type, created_by)
           VALUES ($1, $2, $3, $4, $5, 'CUSTOM', $6)`,
          [randomUUID(), f.tenant, f.co, manual.id, `manual-${f.co.slice(0, 8)}.test`, ACTOR],
        ),
      'storefront_domains_public_only',
      'domain untuk storefront internal',
    );
    const d = randomUUID();
    await db.query(
      `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain,
          domain_type, created_by)
       VALUES ($1, $2, $3, $4, $5, 'CUSTOM', $6)`,
      [d, f.tenant, f.co, f.storefront, `web-${f.co.slice(0, 8)}.test`, ACTOR],
    );
    await rejects(
      () =>
        db.query(`UPDATE storefront_domains SET storefront_id = $2 WHERE id = $1`, [d, manual.id]),
      'storefront_domains_public_only',
      'domain dipindah ke storefront internal',
    );
    // Nama/status storefront internal tetap dapat diubah DB (dijaga aplikasi, 10 §7.3).
    await db.query(`UPDATE storefronts SET updated_at = now() WHERE id = $1`, [manual.id]);
  });
  // Sebagai app_rw di bawah RLS: penjaga yang sama berlaku.
  await asApp(f, async () => {
    await rejects(
      () => db.query(`UPDATE channels SET code = 'MARKETPLACE' WHERE id = $1`, [manual.channel_id]),
      'channels_code_guard',
      'kode channel MANUAL yang dipakai storefront',
    );
    await rejects(
      () => db.query(`UPDATE channels SET code = 'MANUAL' WHERE id = $1`, [f.channel]),
      'channels_code_guard',
      'kode channel WEBSITE yang dipakai storefront',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain,
              domain_type, created_by)
           VALUES ($1, $2, $3, $4, $5, 'CUSTOM', $6)`,
          [randomUUID(), f.tenant, f.co, manual.id, `app-${f.co.slice(0, 8)}.test`, ACTOR],
        ),
      'storefront_domains_public_only',
      'app_rw: domain untuk storefront internal',
    );
    await rejects(
      () =>
        db.query(
          `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, kind, created_by)
           VALUES ($1, $2, $3, $4, 'Dua', 'MANUAL_ORDER', $5)`,
          [randomUUID(), f.tenant, f.co, f.channel, ACTOR],
        ),
      'storefronts_kind_guard',
      'app_rw: MANUAL_ORDER di channel WEBSITE',
    );
  });
});

test('DEC-R1A-36: bukti diterima oleh pengunggahnya sendiri wajib alasan', async () => {
  const f = F.A1;
  const uploader = await seedUser('cs-a');
  // Pengunggah = peninjau tanpa alasan → ditolak.
  {
    const { p } = await orderWithPayment(f);
    const proof = await insertProof(f, p, { by: 'USER', userId: uploader });
    await toReview(p);
    await insertReceipt(f, p, proof, { user: uploader });
    await inTx(async () => {
      await rejects(
        () => acceptProof(proof, uploader),
        'payment_proofs_self_verify_ck',
        'tanpa alasan',
      );
      await rejects(
        () =>
          db.query(
            `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
                reviewed_at = now(), self_verification_reason = 'pendek' WHERE id = $1`,
            [proof, uploader],
          ),
        'payment_proofs_self_verify_ck',
        'alasan < 10 karakter',
      );
    });
    await db.query(
      `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
          reviewed_at = now(), self_verification_reason = 'Satu-satunya staf Finance hari ini'
        WHERE id = $1`,
      [proof, uploader],
    );
  }
  // Peninjau lain: alasan tidak boleh diisi; tanpa alasan boleh.
  {
    const { p } = await orderWithPayment(f);
    const proof = await insertProof(f, p, { by: 'USER', userId: uploader });
    await toReview(p);
    await insertReceipt(f, p, proof);
    await inTx(async () => {
      await rejects(
        () =>
          db.query(
            `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
                reviewed_at = now(), self_verification_reason = 'Alasan tidak perlu di sini'
              WHERE id = $1`,
            [proof, userA],
          ),
        'payment_proofs_self_verify_ck',
        'alasan untuk peninjau lain',
      );
    });
    await acceptProof(proof, userA);
  }
  // Peninjau ≠ pencatat receipt → ditolak; alasan tidak dapat diubah setelah diterima;
  // alasan spasi saja / > 500 karakter ditolak; isi bukti tetap immutable.
  {
    const { p } = await orderWithPayment(f);
    const proof = await insertProof(f, p, { by: 'USER', userId: uploader });
    await toReview(p);
    await insertReceipt(f, p, proof, { user: userA });
    await inTx(async () => {
      await rejects(
        () => acceptProof(proof, uploader),
        'payment_proofs_accept_reviewer',
        'peninjau ≠ pencatat',
      );
    });
    for (const reason of [' '.repeat(20), 'x'.repeat(501)]) {
      await inTx(async () => {
        await rejects(
          () =>
            db.query(
              `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
                  reviewed_at = now(), self_verification_reason = $3 WHERE id = $1`,
              [proof, userA, reason],
            ),
          'payment_proofs_self_verify_ck',
          `alasan tidak sah (${String(reason.length)})`,
        );
      });
    }
    await inTx(async () => {
      await rejects(
        () => db.query(`UPDATE payment_proofs SET sha256 = $2 WHERE id = $1`, [proof, sha()]),
        'payment_proofs_immutable',
        'isi bukti immutable',
      );
      await rejects(
        () =>
          db.query(
            `UPDATE payment_proofs SET status = 'REJECTED', reviewed_by_user_id = $2,
                reviewed_at = now(), reject_reason = 'Buram', self_verification_reason = $3
              WHERE id = $1`,
            [proof, uploader, 'Alasan untuk bukti ditolak'],
          ),
        'payment_proofs_self_verify_ck',
        'alasan pada REJECTED',
      );
    });
    await acceptProof(proof, userA);
    await inTx(async () => {
      await rejects(
        () =>
          db.query(`UPDATE payment_proofs SET self_verification_reason = $2 WHERE id = $1`, [
            proof,
            'Alasan susulan setelah diterima',
          ]),
        'payment_proofs_immutable',
        'alasan setelah ACCEPTED',
      );
    });
  }
  // Sebagai app_rw: UPDATE kolom alasan diizinkan grant (hasil review mandiri).
  {
    const { p } = await orderWithPayment(f);
    const proof = await insertProof(f, p, { by: 'USER', userId: uploader });
    await toReview(p);
    await insertReceipt(f, p, proof, { user: uploader });
    await asApp(f, async () => {
      await db.query(
        `UPDATE payment_proofs SET status = 'ACCEPTED', reviewed_by_user_id = $2,
            reviewed_at = now(), self_verification_reason = 'Hanya satu staf Finance'
          WHERE id = $1`,
        [proof, uploader],
      );
    });
  }
  // Bukti customer: tanpa alasan.
  {
    const { p } = await orderWithPayment(f);
    const proof = await insertProof(f, p);
    await toReview(p);
    await insertReceipt(f, p, proof);
    await acceptProof(proof, userA);
  }
  const { rows } = await db.query(
    `SELECT privilege_type FROM information_schema.column_privileges
      WHERE table_name = 'payment_proofs' AND column_name = 'self_verification_reason'
        AND grantee = 'app_rw'`,
  );
  assert.deepEqual(
    rows.map((r) => r.privilege_type).sort(),
    ['INSERT', 'SELECT', 'UPDATE'],
    'app_rw: UPDATE kolom alasan',
  );
});
