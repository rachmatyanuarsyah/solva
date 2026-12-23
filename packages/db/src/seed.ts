/**
 * Seeder data sintetis — R0-22.
 *
 * Guardrail 12.7: TIDAK ADA data pelanggan nyata, tidak ada secret, tidak ada
 * akses produksi. Semua nilai di bawah adalah fiksi yang jelas-jelas sintetis
 * (domain `.test`, email `@example.test`, nama "Demo ...").
 *
 * Idempotensi: setiap baris memakai id deterministik (`stableUuid`) dan
 * `ON CONFLICT (id) DO NOTHING`. Menjalankan seeder dua kali tidak menambah
 * baris dan tidak mengubah baris yang sudah ada.
 *
 * Kenapa `ON CONFLICT DO NOTHING` dan bukan `DO UPDATE`: fixture adalah
 * baseline. Bila seseorang mengubah data lewat aplikasi, seeder tidak boleh
 * menimpanya diam-diam — itu akan menyembunyikan bug.
 */
import type { PoolClient } from 'pg';
import { stableUuid } from './uuid.js';

export interface SeedSummary {
  tenants: number;
  companies: number;
  storefronts: number;
  users: number;
  memberships: number;
  roles: number;
  roleAssignments: number;
  modules: number;
  parameters: number;
  domains: number;
}

const id = (label: string) => stableUuid(label);

/**
 * Seeder berjalan lewat RLS yang sama dengan aplikasi — bukan sebagai superuser.
 * Karena itu setiap kelompok baris menyetel `app.tenant_id` lebih dulu. Ini
 * sekaligus membuktikan policy migration 0001 bisa dipakai jalur tulis normal.
 */
async function setTenant(tx: PoolClient, tenantId: string): Promise<void> {
  await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
  await tx.query("SELECT set_config('app.company_id', '', true)");
}

/** Definisi fixture — satu sumber, dipakai seeder dan test. */
export const FIXTURES = {
  plan: { id: id('plan:starter'), code: 'STARTER', name: 'Starter' },

  tenants: [
    { key: 'a', id: id('tenant:a'), slug: 'demo-alpha', name: 'Demo Alpha' },
    { key: 'b', id: id('tenant:b'), slug: 'demo-beta', name: 'Demo Beta' },
  ],

  companies: [
    {
      key: 'a1',
      id: id('company:a1'),
      tenant: 'a',
      legalName: 'PT Demo Alpha Satu',
      displayName: 'Alpha Satu',
    },
    {
      key: 'a2',
      id: id('company:a2'),
      tenant: 'a',
      legalName: 'PT Demo Alpha Dua',
      displayName: 'Alpha Dua',
    },
    {
      key: 'b1',
      id: id('company:b1'),
      tenant: 'b',
      legalName: 'PT Demo Beta Satu',
      displayName: 'Beta Satu',
    },
  ],

  channels: [
    { key: 'a1-web', id: id('channel:a1:web'), company: 'a1', code: 'WEBSITE', name: 'Website' },
    { key: 'a2-web', id: id('channel:a2:web'), company: 'a2', code: 'WEBSITE', name: 'Website' },
    { key: 'b1-web', id: id('channel:b1:web'), company: 'b1', code: 'WEBSITE', name: 'Website' },
    // Channel MANUAL + storefront internal "Order manual" (kontrak R1a 10 §7.3, DEC-R1A-34).
    {
      key: 'a1-man',
      id: id('channel:a1:manual'),
      company: 'a1',
      code: 'MANUAL',
      name: 'Order manual',
    },
    {
      key: 'a2-man',
      id: id('channel:a2:manual'),
      company: 'a2',
      code: 'MANUAL',
      name: 'Order manual',
    },
    {
      key: 'b1-man',
      id: id('channel:b1:manual'),
      company: 'b1',
      code: 'MANUAL',
      name: 'Order manual',
    },
  ],

  storefronts: [
    {
      key: 'a1-main',
      id: id('storefront:a1:main'),
      company: 'a1',
      channel: 'a1-web',
      name: 'Alpha Satu Store',
    },
    {
      key: 'a2-main',
      id: id('storefront:a2:main'),
      company: 'a2',
      channel: 'a2-web',
      name: 'Alpha Dua Store',
    },
    {
      key: 'b1-main',
      id: id('storefront:b1:main'),
      company: 'b1',
      channel: 'b1-web',
      name: 'Beta Satu Store',
    },
    ...(['a1', 'a2', 'b1'] as const).map((c) => ({
      key: `${c}-manual`,
      id: id(`storefront:${c}:manual`),
      company: c,
      channel: `${c}-man`,
      name: 'Order manual',
      kind: 'MANUAL_ORDER' as const,
    })),
  ],

  domains: [
    { key: 'a1', id: id('domain:a1'), storefront: 'a1-main', domain: 'alpha-satu.example.test' },
    { key: 'a2', id: id('domain:a2'), storefront: 'a2-main', domain: 'alpha-dua.example.test' },
    { key: 'b1', id: id('domain:b1'), storefront: 'b1-main', domain: 'beta-satu.example.test' },
  ],

  users: [
    {
      key: 'owner-a',
      id: id('user:owner-a'),
      email: 'owner.alpha@example.test',
      name: 'Demo Owner Alpha',
    },
    {
      key: 'staff-a',
      id: id('user:staff-a'),
      email: 'staff.alpha@example.test',
      name: 'Demo Staff Alpha',
    },
    {
      key: 'owner-b',
      id: id('user:owner-b'),
      email: 'owner.beta@example.test',
      name: 'Demo Owner Beta',
    },
  ],

  roles: [
    { key: 'a-owner', id: id('role:a:owner'), tenant: 'a', roleKey: 'owner', name: 'Owner' },
    { key: 'a-staff', id: id('role:a:staff'), tenant: 'a', roleKey: 'staff', name: 'Staff' },
    { key: 'b-owner', id: id('role:b:owner'), tenant: 'b', roleKey: 'owner', name: 'Owner' },
  ],

  permissions: [
    {
      key: 'tenant.company.read',
      category: 'tenancy',
      description: 'Baca data company',
      platformOnly: false,
    },
    {
      key: 'tenant.company.manage',
      category: 'tenancy',
      description: 'Kelola data company',
      platformOnly: false,
    },
    {
      key: 'platform.tenant.provision',
      category: 'platform',
      description: 'Provision tenant baru',
      platformOnly: true,
    },
  ],

  modules: [
    { key: 'catalog', scope: 'COMPANY', defaultState: 'ACTIVE' },
    { key: 'analytics', scope: 'TENANT', defaultState: 'DISABLED' },
  ],

  parameters: [
    { key: 'tax.default_rate', scope: 'COMPANY', valueType: 'DECIMAL', defaultValue: { v: 0.11 } },
    {
      key: 'checkout.guest_allowed',
      scope: 'TENANT',
      valueType: 'BOOLEAN',
      defaultValue: { v: true },
    },
  ],
} as const;

/**
 * Seed seluruh fixture. Wajib dijalankan sebagai role migrasi/owner (bukan
 * `app_rw`): RLS FORCE akan menolak insert lintas tenant dari role aplikasi.
 */
export async function seedFixtures(tx: PoolClient): Promise<SeedSummary> {
  const summary: SeedSummary = {
    tenants: 0,
    companies: 0,
    storefronts: 0,
    users: 0,
    memberships: 0,
    roles: 0,
    roleAssignments: 0,
    modules: 0,
    parameters: 0,
    domains: 0,
  };

  const tenantId = (key: string) => FIXTURES.tenants.find((t) => t.key === key)!.id;
  const company = (key: string) => FIXTURES.companies.find((c) => c.key === key)!;
  const channel = (key: string) => FIXTURES.channels.find((c) => c.key === key)!;
  const storefront = (key: string) => FIXTURES.storefronts.find((s) => s.key === key)!;
  const user = (key: string) => FIXTURES.users.find((u) => u.key === key)!;
  const role = (key: string) => FIXTURES.roles.find((r) => r.key === key)!;

  // --- plan ---
  await tx.query(
    `INSERT INTO plans (id, code, name, status) VALUES ($1,$2,$3,'ACTIVE')
     ON CONFLICT (id) DO NOTHING`,
    [FIXTURES.plan.id, FIXTURES.plan.code, FIXTURES.plan.name],
  );

  // --- tenants ---
  for (const t of FIXTURES.tenants) {
    const r = await tx.query(
      `INSERT INTO tenants (id, slug, name, plan_id, status, provisioned_at)
       VALUES ($1,$2,$3,$4,'ACTIVE', now())
       ON CONFLICT (id) DO NOTHING`,
      [t.id, t.slug, t.name, FIXTURES.plan.id],
    );
    summary.tenants += r.rowCount ?? 0;
  }

  // --- companies ---
  for (const c of FIXTURES.companies) {
    await setTenant(tx, tenantId(c.tenant));
    const r = await tx.query(
      `INSERT INTO companies (id, tenant_id, legal_name, display_name, status, created_by)
       VALUES ($1,$2,$3,$4,'ACTIVE',$5)
       ON CONFLICT (id) DO NOTHING`,
      [c.id, tenantId(c.tenant), c.legalName, c.displayName, user('owner-a').id],
    );
    summary.companies += r.rowCount ?? 0;
  }

  // --- channels ---
  for (const ch of FIXTURES.channels) {
    const co = company(ch.company);
    await setTenant(tx, tenantId(co.tenant));
    await tx.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, status, created_by)
       VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING`,
      [ch.id, tenantId(co.tenant), co.id, ch.code, ch.name, user('owner-a').id],
    );
  }

  // --- storefronts ---
  for (const s of FIXTURES.storefronts) {
    const co = company(s.company);
    await setTenant(tx, tenantId(co.tenant));
    const manual = 'kind' in s && s.kind === 'MANUAL_ORDER';
    // Channel dicari menurut kode: migration 0020 mungkin sudah membuat channel MANUAL dan
    // storefront internalnya dengan id acak (seed ulang tetap idempotent).
    const r = await tx.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, kind,
          created_by)
       SELECT $1, $2, $3, ch.id, $5, 'ACTIVE', $6, $7
         FROM channels ch
        WHERE ch.tenant_id = $2 AND ch.company_id = $3 AND ch.code = $4
       ${
         manual
           ? `ON CONFLICT (tenant_id, company_id) WHERE kind = 'MANUAL_ORDER' DO NOTHING`
           : 'ON CONFLICT (id) DO NOTHING'
       }`,
      [
        s.id,
        tenantId(co.tenant),
        co.id,
        channel(s.channel).code,
        s.name,
        manual ? 'MANUAL_ORDER' : 'PUBLIC',
        user('owner-a').id,
      ],
    );
    summary.storefronts += r.rowCount ?? 0;
  }

  // --- domains ---
  for (const d of FIXTURES.domains) {
    const sf = storefront(d.storefront);
    const co = company(sf.company);
    await setTenant(tx, tenantId(co.tenant));
    const r = await tx.query(
      `INSERT INTO storefront_domains
         (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, verified_at, activated_at, created_by)
       VALUES ($1,$2,$3,$4,$5,'CUSTOM','ACTIVE', true, now(), now(), $6)
       ON CONFLICT (id) DO NOTHING`,
      [d.id, tenantId(co.tenant), co.id, sf.id, d.domain, user('owner-a').id],
    );
    summary.domains += r.rowCount ?? 0;
  }

  // --- users ---
  for (const u of FIXTURES.users) {
    const r = await tx.query(
      `INSERT INTO users (id, email_normalized, display_name, status)
       VALUES ($1,$2,$3,'ACTIVE')
       ON CONFLICT (id) DO NOTHING`,
      [u.id, u.email.toLowerCase(), u.name],
    );
    summary.users += r.rowCount ?? 0;
  }

  // --- memberships ---
  const memberships = [
    { tenant: 'a', user: 'owner-a' },
    { tenant: 'a', user: 'staff-a' },
    { tenant: 'b', user: 'owner-b' },
  ];
  for (const m of memberships) {
    await setTenant(tx, tenantId(m.tenant));
    const r = await tx.query(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
       VALUES ($1,$2,$3,'ACTIVE',$4)
       ON CONFLICT (id) DO NOTHING`,
      [
        id(`tenant-membership:${m.tenant}:${m.user}`),
        tenantId(m.tenant),
        user(m.user).id,
        user('owner-a').id,
      ],
    );
    summary.memberships += r.rowCount ?? 0;
  }

  const companyMemberships = [
    { company: 'a1', user: 'owner-a' },
    { company: 'a1', user: 'staff-a' },
    { company: 'a2', user: 'owner-a' },
    { company: 'b1', user: 'owner-b' },
  ];
  for (const m of companyMemberships) {
    const co = company(m.company);
    await setTenant(tx, tenantId(co.tenant));
    const r = await tx.query(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES ($1,$2,$3,$4,'ACTIVE',$5)
       ON CONFLICT (id) DO NOTHING`,
      [
        id(`company-membership:${m.company}:${m.user}`),
        tenantId(co.tenant),
        co.id,
        user(m.user).id,
        user('owner-a').id,
      ],
    );
    summary.memberships += r.rowCount ?? 0;
  }

  // --- permissions (katalog) ---
  for (const p of FIXTURES.permissions) {
    await tx.query(
      `INSERT INTO permissions (id, key, category, description, available_from, is_platform_only)
       VALUES ($1,$2,$3,$4,'R0',$5)
       ON CONFLICT (id) DO NOTHING`,
      [id(`permission:${p.key}`), p.key, p.category, p.description, p.platformOnly],
    );
  }

  // --- roles ---
  for (const r0 of FIXTURES.roles) {
    await setTenant(tx, tenantId(r0.tenant));
    const r = await tx.query(
      `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
       VALUES ($1,$2,$3,$4, false, true, $5)
       ON CONFLICT (id) DO NOTHING`,
      [r0.id, tenantId(r0.tenant), r0.roleKey, r0.name, user('owner-a').id],
    );
    summary.roles += r.rowCount ?? 0;
  }

  // --- role_permissions ---
  const rolePerms = [
    { role: 'a-owner', permission: 'tenant.company.read', scope: 'TENANT' },
    { role: 'a-owner', permission: 'tenant.company.manage', scope: 'TENANT' },
    { role: 'a-staff', permission: 'tenant.company.read', scope: 'COMPANY' },
    { role: 'b-owner', permission: 'tenant.company.read', scope: 'TENANT' },
  ];
  for (const rp of rolePerms) {
    const ro = role(rp.role);
    await setTenant(tx, tenantId(ro.tenant));
    await tx.query(
      `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO NOTHING`,
      [
        id(`role-permission:${rp.role}:${rp.permission}`),
        tenantId(ro.tenant),
        ro.id,
        rp.permission,
        rp.scope,
        user('owner-a').id,
      ],
    );
  }

  // --- role_assignments ---
  const assignments = [
    { key: 'a-owner-tenant', role: 'a-owner', user: 'owner-a', scope: 'TENANT', company: null },
    { key: 'a-staff-company', role: 'a-staff', user: 'staff-a', scope: 'COMPANY', company: 'a1' },
    { key: 'b-owner-tenant', role: 'b-owner', user: 'owner-b', scope: 'TENANT', company: null },
  ];
  for (const a of assignments) {
    const ro = role(a.role);
    const co = a.company ? company(a.company) : null;
    await setTenant(tx, tenantId(ro.tenant));
    const r = await tx.query(
      `INSERT INTO role_assignments
         (id, tenant_id, company_id, user_id, role_id, scope_type, granted_by, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (id) DO NOTHING`,
      [
        id(`role-assignment:${a.key}`),
        tenantId(ro.tenant),
        co?.id ?? null,
        user(a.user).id,
        ro.id,
        a.scope,
        user('owner-a').id,
        user('owner-a').id,
      ],
    );
    summary.roleAssignments += r.rowCount ?? 0;
  }

  // --- module definitions & settings ---
  for (const m of FIXTURES.modules) {
    await tx.query(
      `INSERT INTO module_definitions (id, module_key, scope, default_state, available_from)
       VALUES ($1,$2,$3,$4,'R0')
       ON CONFLICT (id) DO NOTHING`,
      [id(`module:${m.key}`), m.key, m.scope, m.defaultState],
    );
  }
  const moduleSettings = [
    { key: 'a1-catalog', company: 'a1', module: 'catalog', state: 'ACTIVE' },
    { key: 'a2-catalog', company: 'a2', module: 'catalog', state: 'ACTIVE' },
    { key: 'b1-catalog', company: 'b1', module: 'catalog', state: 'ACTIVE' },
    { key: 'a-analytics', company: null, module: 'analytics', state: 'DISABLED', tenant: 'a' },
  ];
  for (const ms of moduleSettings) {
    const co = ms.company ? company(ms.company) : null;
    const tId = co ? tenantId(co.tenant) : tenantId(ms.tenant!);
    await setTenant(tx, tId);
    const r = await tx.query(
      `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO NOTHING`,
      [
        id(`module-setting:${ms.key}`),
        tId,
        co?.id ?? null,
        ms.module,
        ms.state,
        user('owner-a').id,
      ],
    );
    summary.modules += r.rowCount ?? 0;
  }

  // --- config parameter definitions & values ---
  for (const p of FIXTURES.parameters) {
    await tx.query(
      `INSERT INTO config_parameter_definitions
         (id, parameter_key, scope, value_type, default_value, available_from)
       VALUES ($1,$2,$3,$4,$5::jsonb,'R0')
       ON CONFLICT (id) DO NOTHING`,
      [id(`parameter:${p.key}`), p.key, p.scope, p.valueType, JSON.stringify(p.defaultValue)],
    );
  }
  const parameterValues = [
    { key: 'a1-tax', company: 'a1', parameter: 'tax.default_rate', value: { v: 0.11 } },
    { key: 'b1-tax', company: 'b1', parameter: 'tax.default_rate', value: { v: 0.11 } },
    { key: 'a-guest', tenant: 'a', parameter: 'checkout.guest_allowed', value: { v: true } },
  ];
  for (const pv of parameterValues) {
    const co = pv.company ? company(pv.company) : null;
    const tId = co ? tenantId(co.tenant) : tenantId(pv.tenant!);
    await setTenant(tx, tId);
    const r = await tx.query(
      `INSERT INTO config_parameters (id, tenant_id, company_id, parameter_key, value, created_by)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6)
       ON CONFLICT (id) DO NOTHING`,
      [
        id(`parameter-value:${pv.key}`),
        tId,
        co?.id ?? null,
        pv.parameter,
        JSON.stringify(pv.value),
        user('owner-a').id,
      ],
    );
    summary.parameters += r.rowCount ?? 0;
  }

  return summary;
}
