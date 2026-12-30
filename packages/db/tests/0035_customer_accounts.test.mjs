/**
 * R1a S2b — migration 0035 (akun customer). Kontrak: docs/contracts/r1a/18-kontrak-akun-customer.md §2.
 *
 *   (migrasi)   Run kedua idempotent; RLS FORCE di tiga tabel baru.
 *   AT-ACC-01   (lapisan DB) REGISTERED wajib punya kredensial dan tidak kembali GUEST; permintaan
 *               tautan hanya dapat diperpendek dan dipakai sekali.
 *   AT-ACC-03   (lapisan DB) Sesi CUSTOMER menunjuk akun, sesi staf menunjuk user; RLS.
 *   AT-ACC-05/08 (lapisan DB) Cart tepat satu pemilik; 10 alamat dan satu default.
 *   AT-ACC-07   (lapisan DB) account_linked_at hanya dari NULL, hanya order customer.
 *
 * Database sekali pakai; data sintetis.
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
const FILE = '0035_customer_accounts.sql';
const DB_MAIN = `solva_acc_${process.pid}`;
const ACTOR = randomUUID();

let admin;
let db;
const F = {};

const migrationSql = (file) =>
  readFileSync(join(MIGRATIONS, file), 'utf8')
    .split('\n')
    .filter((line) => !line.startsWith('\\'))
    .join('\n');

async function rejects(sql, params, constraint) {
  await db.query('SAVEPOINT t');
  try {
    await db.query(sql, params);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT t');
    assert.equal(e.constraint ?? e.code, constraint, e.message);
    return;
  }
  await db.query('ROLLBACK TO SAVEPOINT t');
  assert.fail(`${constraint}: diharapkan ditolak`);
}

/** Jalankan fn sebagai app_rw dengan konteks company, selalu ROLLBACK. */
async function asApp(f, fn) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL ROLE app_rw');
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [f.tenant]);
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [f.co]);
    return await fn();
  } finally {
    await db.query('ROLLBACK');
  }
}

async function seed(plan) {
  const f = {
    tenant: randomUUID(),
    co: randomUUID(),
    channel: randomUUID(),
    storefront: randomUUID(),
    account: randomUUID(),
    email: `ani-${randomUUID().slice(0, 8)}@contoh.test`,
  };
  await db.query(
    `INSERT INTO tenants (id, slug, name, plan_id, status) VALUES ($1, $2, $2, $3, 'ACTIVE')`,
    [f.tenant, `acc-${f.tenant.slice(0, 8)}`, plan],
  );
  await db.query(
    `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
     VALUES ($1, $2, 'PT Acc', 'Acc', 'ACTIVE', $3)`,
    [f.co, f.tenant, ACTOR],
  );
  await db.query(
    `INSERT INTO channels (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'WEBSITE', 'Web', $4)`,
    [f.channel, f.tenant, f.co, ACTOR],
  );
  await db.query(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, created_by)
     VALUES ($1, $2, $3, $4, 'Toko', $5)`,
    [f.storefront, f.tenant, f.co, f.channel, ACTOR],
  );
  await db.query(
    `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email, full_name)
     VALUES ($1, $2, $3, $4, $4, 'Ani')`,
    [f.account, f.tenant, f.co, f.email],
  );
  return f;
}

before(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin.query(`CREATE DATABASE ${DB_MAIN}`);
  const target = new URL(url);
  target.pathname = `/${DB_MAIN}`;
  db = new Client({ connectionString: target.toString() });
  await db.connect();
  const files = readdirSync(MIGRATIONS)
    .filter((x) => /^\d{4}_.*\.sql$/.test(x) && x <= FILE)
    .sort();
  for (const x of files) await db.query(migrationSql(x));
  const plan = randomUUID();
  await db.query(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'ACC')`, [
    plan,
    `ACC-${plan.slice(0, 6)}`,
  ]);
  F.A = await seed(plan);
  F.B = await seed(plan);
});

after(async () => {
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DB_MAIN}`);
  await admin?.end();
});

const NEW_TABLES = ['customer_credentials', 'customer_addresses', 'customer_access_requests'];
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$sintetis$sintetis';

test('migrasi 0035: idempotent; RLS FORCE', async () => {
  await db.query(migrationSql(FILE));
  for (const t of NEW_TABLES) {
    const { rows } = await db.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = $1`,
      [t],
    );
    assert.deepEqual(rows[0], { relrowsecurity: true, relforcerowsecurity: true }, t);
  }
});

const credential = (f) => [
  `INSERT INTO customer_credentials (id, tenant_id, company_id, customer_account_id, password_hash)
   VALUES ($1, $2, $3, $4, $5)`,
  [randomUUID(), f.tenant, f.co, f.account, HASH],
];
const activate = (f) => [
  `UPDATE customer_accounts SET kind = 'REGISTERED', activated_at = now() WHERE id = $1`,
  [f.account],
];

test('AT-ACC-01 (DB): kredensial wajib; tidak kembali GUEST; hash argon2id; RLS', async () => {
  const f = F.A;
  await asApp(f, async () => {
    await rejects(...activate(f), 'customer_accounts_credential_required');
    await db.query(...credential(f));
    await db.query(...activate(f));
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    await rejects(
      `UPDATE customer_accounts SET kind = 'GUEST', activated_at = NULL WHERE id = $1`,
      [f.account],
      'customer_accounts_identity_immutable',
    );
    await rejects(
      `UPDATE customer_credentials SET password_hash = 'polos' WHERE customer_account_id = $1`,
      [f.account],
      'customer_credentials_hash_ck',
    );
    // Email tidak termasuk grant UPDATE.
    await rejects(`UPDATE customer_accounts SET email = 'x@y.test'`, [], '42501');
    await db.query(`SELECT set_config('app.company_id', $1, true)`, [F.B.co]);
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM customer_credentials`);
    assert.equal(rows[0].n, 0, 'company lain tidak terlihat');
  });
});

test('AT-ACC-01 (DB): permintaan tautan hanya diperpendek dan dipakai sekali', async () => {
  const f = F.A;
  await asApp(f, async () => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO customer_access_requests (id, tenant_id, company_id, storefront_id,
          email_normalized, client_hash, token_hash, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '1 day')`,
      [id, f.tenant, f.co, f.storefront, f.email, randomBytes(32), randomBytes(32)],
    );
    const update = (set) => [`UPDATE customer_access_requests SET ${set} WHERE id = $1`, [id]];
    await rejects(
      ...update(`expires_at = expires_at + interval '1 minute'`),
      'customer_access_requests_guard',
    );
    await db.query(...update(`expires_at = expires_at - interval '1 hour'`));
    await db.query(...update(`used_at = now()`));
    await rejects(...update(`used_at = NULL`), 'customer_access_requests_guard');
    await rejects(...update(`email_normalized = 'x@y.test'`), '42501');
  });
});

test('AT-ACC-03 (DB): pemilik sesi sesuai audience', async () => {
  const f = F.A;
  const insert = (audience, user, account) => [
    `INSERT INTO sessions (id, tenant_id, company_id, storefront_id, user_id, customer_account_id,
        audience, token_hash, csrf_secret_hash, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'x', now() + interval '1 day')`,
    [
      randomUUID(),
      f.tenant,
      f.co,
      f.storefront,
      user,
      account,
      audience,
      randomBytes(32).toString('hex'),
    ],
  ];
  await asApp(f, async () => {
    await db.query(...insert('CUSTOMER', null, f.account));
    await rejects(...insert('CUSTOMER', null, null), 'sessions_principal_ck');
    await rejects(...insert('STAFF', null, f.account), 'sessions_principal_ck');
    // Akun company lain ditolak FK komposit.
    await rejects(...insert('CUSTOMER', null, F.B.account), 'sessions_customer_account_fk');
  });
});

test('AT-ACC-05/08 (DB): pemilik cart; 10 alamat; satu default', async () => {
  const f = F.A;
  const cart = (token, account) => [
    `INSERT INTO carts (id, tenant_id, company_id, storefront_id, token_hash, customer_account_id,
        expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days')`,
    [randomUUID(), f.tenant, f.co, f.storefront, token, account],
  ];
  const address = (isDefault) => [
    `INSERT INTO customer_addresses (id, tenant_id, company_id, customer_account_id, label,
        recipient_name, phone, line1, district, city, province, postal_code, is_default)
     VALUES ($1, $2, $3, $4, 'Rumah', 'Ani', '+6281234567890', 'Jl. Contoh 1', 'Coblong',
        'Bandung', 'Jawa Barat', '40132', $5)`,
    [randomUUID(), f.tenant, f.co, f.account, isDefault],
  ];
  await asApp(f, async () => {
    await db.query(...cart(null, f.account));
    await rejects(...cart(null, f.account), 'carts_active_account_uq');
    await rejects(...cart(null, null), 'carts_owner_ck');
    await rejects(...cart(randomBytes(32), f.account), 'carts_owner_ck');

    await db.query(...address(true));
    await rejects(...address(true), 'customer_addresses_default_uq');
    for (let i = 0; i < 9; i += 1) await db.query(...address(false));
    await rejects(...address(false), 'customer_addresses_max');
  });
});

test('AT-ACC-07 (DB): account_linked_at hanya dari NULL dan hanya order customer', async () => {
  const f = F.A;
  const order = async (actor, number) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO orders (id, tenant_id, company_id, storefront_id, channel_id, order_number,
          customer_account_id, shipping_method_id, status, subtotal_amount, prices_include_tax,
          total_amount, snapshot, created_actor_type, created_by, checkout_email_hash,
          checkout_device_hash, checkout_ip_hash, placed_at, payment_deadline_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PLACED', 10, true, 10, '{}', $9, $10, $11, $11,
          $11, now(), now() + interval '1 day')`,
      [
        id,
        f.tenant,
        f.co,
        f.storefront,
        f.channel,
        number,
        f.account,
        randomUUID(),
        actor,
        actor === 'STAFF' ? ACTOR : null,
        randomBytes(32),
      ],
    );
    return id;
  };
  // Baris order dibuat tanpa FK baris/metode kirim; hanya trigger UPDATE yang diuji.
  await db.query(`SET session_replication_role = replica`);
  const customer = await order('CUSTOMER', 'SO-2026-000001');
  const staff = await order('STAFF', 'SO-2026-000002');
  await db.query(`SET session_replication_role = origin`);
  const link = (id, value = 'now()') => [
    `UPDATE orders SET account_linked_at = ${value} WHERE id = $1`,
    [id],
  ];
  await asApp(f, async () => {
    await rejects(...link(staff), 'orders_account_linked_ck');
    await db.query(...link(customer));
    await rejects(...link(customer, 'NULL'), 'orders_immutable');
    await rejects(...link(customer, `now() + interval '1 day'`), 'orders_immutable');
  });
});
