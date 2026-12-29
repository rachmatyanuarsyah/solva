/** Data dan pembantu bersama uji analytics (S11). Data sintetis. */
/* global process */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  getAnalyticsSettings,
  getConsentSettings,
  loadActorGrants,
  placeGuestOrder,
  provisionTenant,
  recordConsent,
  seedRegistry,
  setCartLine,
  updateAnalyticsSettings,
} from '../../dist/index.js';

export const ADMIN_URL =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/solva';
export const APP_URL =
  process.env.APP_DATABASE_URL ?? 'postgres://app_rw:app_rw@127.0.0.1:5432/solva';
export const PLAN = `ANL-${randomUUID().slice(0, 8)}`;
export const KEY = randomBytes(32);
export const SECRET = 'token-sintetis-123456';
export const POLICY = 'https://toko.example/privasi';

export let admin;
export let pool;
export const key = () => randomUUID();
export const q = (sql, params) => admin.query(sql, params);

export const rejectsCode = (promise, code, reason) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, code, err.message);
    if (reason !== undefined) assert.equal(err.details?.reason, reason);
    return true;
  });
export const rejectsField = (promise, field) =>
  assert.rejects(promise, (err) => {
    assert.equal(err.code, 'VALIDATION_FAILED', err.message);
    assert.deepEqual(Object.keys(err.details.fieldErrors), [field]);
    return true;
  });

export async function makeUser() {
  const id = key();
  await q(
    `INSERT INTO users (id, email_normalized, display_name, status) VALUES ($1, $2, 'Uji', 'ACTIVE')`,
    [id, `anl-${id.slice(0, 8)}@contoh.test`],
  );
  return id;
}

export async function tenant() {
  const owner = await makeUser();
  const slug = `anl-${key().slice(0, 8)}`;
  const p = await provisionTenant(admin, {
    idempotencyKey: key(),
    slug,
    tenantName: 'Tenant Analytics',
    planCode: PLAN,
    company: { legalName: 'PT Analytics', displayName: 'Toko' },
    owner: { userId: owner },
    storefront: { name: 'Toko', subdomain: slug },
    correlationId: key(),
  });
  const { rows } = await q(
    `SELECT id, channel_id, kind FROM storefronts WHERE company_id = $1 ORDER BY kind DESC`,
    [p.companyId],
  );
  const site = rows.find((r) => r.kind === 'PUBLIC');
  return {
    tenantId: p.tenantId,
    companyId: p.companyId,
    owner,
    storefrontId: site.id,
    manualId: rows.find((r) => r.kind === 'MANUAL_ORDER')?.id,
    site: {
      tenantId: p.tenantId,
      companyId: p.companyId,
      storefrontId: site.id,
      channelId: site.channel_id,
      isPrimaryHost: true,
    },
  };
}

export async function staff(t, role) {
  const id = await makeUser();
  for (const [table, extra, params] of [
    ['tenant_memberships', '', []],
    ['company_memberships', ', company_id', [t.companyId]],
  ])
    await q(
      `INSERT INTO ${table} (id, tenant_id, user_id, status, created_by${extra})
       VALUES ($1, $2, $3, 'ACTIVE', $3${params.length ? ', $4' : ''})`,
      [key(), t.tenantId, id, ...params],
    );
  await q(
    `INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, created_by)
     SELECT $1, $2, $3, $4, id, 'COMPANY', $4 FROM roles WHERE tenant_id = $2 AND key = $5`,
    [key(), t.tenantId, t.companyId, id, role],
  );
  return id;
}

/** Izin nyata dari role, seperti `resolveContext`. */
export async function as(t, userId = t.owner, analytics = { environment: 'test', secretKey: KEY }) {
  const c = await pool.connect();
  let grants;
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [t.tenantId]);
    ({ grants } = await loadActorGrants(c, t.tenantId, userId, { companyId: t.companyId }));
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
  return {
    pool,
    analytics,
    ctx: {
      correlationId: key(),
      audience: 'STAFF',
      userId,
      tenantId: t.tenantId,
      companyId: t.companyId,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set(grants.map((g) => `${g.permissionKey}@${g.scope}`)),
      platformRoles: new Set(),
      mfaSatisfied: true,
    },
  };
}

export const GA4 = {
  destination: 'GA4',
  publicId: 'G-ABC1234',
  browserEnabled: true,
  serverEnabled: false,
};
export const META = {
  destination: 'META',
  publicId: '1234567890',
  testEventCode: 'TEST123',
  browserEnabled: true,
  serverEnabled: false,
};
export const TIKTOK = {
  destination: 'TIKTOK',
  publicId: 'CABCDEF1234567',
  testEventCode: 'TEST9',
  browserEnabled: true,
  serverEnabled: false,
};

/** Ubah baris melewati trigger (superuser), untuk memundurkan waktu. */
export async function force(sql, params) {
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

/** Toko publik kedua di company yang sama. */
export async function secondStore(t) {
  const id = key();
  await q(
    `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
     VALUES ($1, $2, $3, $4, 'Toko dua', 'ACTIVE', $5)`,
    [id, t.tenantId, t.companyId, t.site.channelId, t.owner],
  );
  return { ...t, storefrontId: id, site: { ...t.site, storefrontId: id } };
}

export const viewOf = async (call, t) =>
  (await getAnalyticsSettings(call)).storefronts.find((s) => s.storefrontId === t.storefrontId);

/** Simpan dengan versi terbaru yang terlihat. */
export async function save(call, t, destinations, extra = {}) {
  const { updatedAt } = await viewOf(call, t);
  return updateAnalyticsSettings(call, {
    storefrontId: t.storefrontId,
    privacyPolicyUrl: POLICY,
    expectedUpdatedAt: updatedAt,
    destinations,
    idempotencyKey: key(),
    ...extra,
  });
}

export const visitor = (t, environment = 'test') => {
  const throttled = [];
  return {
    pool,
    site: t.site,
    correlationId: key(),
    environment,
    throttled,
    throttle: (kind) => throttled.push(kind),
  };
};
export const choose = async (v, analytics, marketing, subjectRef = null, notice) => {
  const s = notice ?? (await getConsentSettings(v));
  return recordConsent(v, {
    subjectRef,
    categories: { analytics, marketing },
    policyVersion: s.policyVersion,
    noticeHash: s.noticeHash,
  });
};
export const recordsOf = async (t) =>
  (
    await q(
      `SELECT subject_ref, categories, recipients, policy_version, withdrawn_at IS NOT NULL AS closed
         FROM consent_records WHERE storefront_id = $1 ORDER BY granted_at, id`,
      [t.storefrontId],
    )
  ).rows;

export const SECRETS = { identityKey: randomBytes(32), orderTokenKey: randomBytes(32) };
export const AGENT = 'Mozilla/5.0 (Uji) Contoh/1.0';
export const TRACKING = {
  attribution: {
    utm_source: 'facebook',
    utm_medium: 'cpc',
    utm_campaign: 'promo akhir tahun',
    utm_content: '120211234567890123',
    utm_term: 'kopi',
    path: '/produk/kopi',
    referrer: 'l.facebook.com',
    gclid: 'Cj0KCQ-klik',
    fbclid: 'IwAR0-klik',
    ttclid: 'E.C.P.klik',
  },
  cookies: {
    _ga: 'GA1.1.123456789.1700000000',
    _ga_ABC1234: 'GS2.1.s1747136532$o1$g0$t1747136532$j60$l0$h0',
    _ga_LAIN999: 'GS1.1.999.1.0.0.0.0.0',
    _fbp: 'fb.1.1700000000000.1234567890',
    _fbc: 'fb.1.1700000000000.IwAR0-klik',
    _ttp: 'abcDEF-123',
  },
  userAgent: AGENT,
};
export const SOURCE = {
  utm_source: 'facebook',
  utm_medium: 'cpc',
  utm_campaign: 'promo akhir tahun',
  utm_content: '120211234567890123',
  utm_term: 'kopi',
  landing_path: '/produk/kopi',
  referrer: 'l.facebook.com',
};
export const GA = { ga_client_id: '123456789.1700000000', ga_session_id: '1747136532' };
export const ADS = {
  gclid: 'Cj0KCQ-klik',
  fbclid: 'IwAR0-klik',
  ttclid: 'E.C.P.klik',
  fbp: 'fb.1.1700000000000.1234567890',
  fbc: 'fb.1.1700000000000.IwAR0-klik',
  ttp: 'abcDEF-123',
  user_agent: AGENT,
};

/** Toko siap checkout dengan ketiga tujuan aktif. */
export async function shop(destinations = [GA4, META, TIKTOK]) {
  const t = await tenant();
  await save(await as(t), t, destinations);
  const [uom, product, sku, method] = [key(), key(), key(), key()];
  const base = [t.tenantId, t.companyId];
  await q(
    `INSERT INTO uoms (id, tenant_id, company_id, code, name, created_by)
     VALUES ($1, $2, $3, 'UJI', 'Uji', $4)`,
    [uom, ...base, t.owner],
  );
  await q(
    `INSERT INTO products (id, tenant_id, company_id, name, slug, status, created_by)
     VALUES ($1, $2, $3, 'Kopi', $4, 'ACTIVE', $5)`,
    [product, ...base, `kopi-${product.slice(0, 8)}`, t.owner],
  );
  await q(
    `INSERT INTO skus (id, tenant_id, company_id, product_id, sku_code, name, base_uom_id, base_price,
        track_inventory, created_by)
     VALUES ($1, $2, $3, $4, $5, '250 g', $6, 25000, false, $7)`,
    [sku, ...base, product, `S-${sku.slice(0, 8)}`, uom, t.owner],
  );
  await q(
    `INSERT INTO cash_bank_accounts (id, tenant_id, company_id, code, kind, name, bank_name,
        account_number, account_holder, show_for_transfer, created_by)
     VALUES ($1, $2, $3, 'BANK-UJI', 'BANK', 'Bank', 'Bank Contoh', '1234567890', 'PT', true, $4)`,
    [key(), ...base, t.owner],
  );
  await q(
    `INSERT INTO company_policy_approvals (id, tenant_id, company_id, policy_version_id,
        approval_kind, approved_by, signer_title, build_ref, checklist_ref, created_by)
     SELECT $1, $2, $3, v.id, 'INTERNAL', $4, 'Direktur', 'test', 'C.1 sintetis', $4
       FROM posting_policy_versions v
      WHERE v.effective_from <= now() ORDER BY v.version_no DESC LIMIT 1`,
    [key(), ...base, t.owner],
  );
  await q(
    `INSERT INTO shipping_methods (id, tenant_id, company_id, storefront_id, code, name, method_type,
        pickup_note, created_by)
     VALUES ($1, $2, $3, $4, 'AMBILUJI', 'Ambil', 'PICKUP', 'Jl. Contoh 1', $5)`,
    [method, ...base, t.storefrontId, t.owner],
  );
  return { ...t, sku, method };
}

export let ipSeq = 0;
export async function draft(t, tracking) {
  const call = { pool, site: t.site, correlationId: key() };
  const { cartToken } = await setCartLine(call, { skuId: t.sku, qty: 1 });
  ipSeq += 1;
  return [
    { ...call, secrets: SECRETS, clientIp: `10.8.0.${String(ipSeq)}`, requestHost: 'toko.test' },
    {
      cartToken,
      idempotencyKey: key(),
      customer: {
        email: `budi-${key().slice(0, 6)}@contoh.test`,
        fullName: 'Budi Santoso',
        phone: '081234567890',
      },
      shippingMethodId: t.method,
      deviceId: key(),
      expected: {
        lines: [{ skuId: t.sku, unitPrice: '25000' }],
        shippingAmount: '0',
        total: '25000',
      },
      ...(tracking === undefined ? {} : { tracking }),
    },
  ];
}
export const order = async (t, tracking) => placeGuestOrder(...(await draft(t, tracking)));

export async function openFixture() {
  admin = new Pool({ connectionString: ADMIN_URL, max: 4 });
  pool = new Pool({ connectionString: APP_URL, max: 6 });
  await seedRegistry(admin);
  // Gerbang tenant kedua (DEF-R1A-30): data uji, bukan review akuntan sungguhan.
  await q(
    `UPDATE posting_policy_versions
        SET review_status = 'ACCOUNTANT_REVIEWED', accountant_name = 'Akuntan Sintetis (uji)',
            accountant_reviewed_at = coalesce(accountant_reviewed_at, now()),
            accountant_report_ref = 'test-fixture'
      WHERE version_no = 1`,
  );
  await q(`INSERT INTO plans (id, code, name) VALUES ($1, $2, 'Analytics')`, [key(), PLAN]);
}

export async function closeFixture() {
  await pool?.end();
  await admin?.end();
}
