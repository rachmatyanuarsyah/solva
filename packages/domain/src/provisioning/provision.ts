/**
 * Provisioning tenant — R0-15 (3.1.1.5).
 *
 * Bentuk yang mengikat:
 *  - CLI + procedure, TANPA layar. Tidak ada layar provisioning di R0; itu
 *    keputusan yang tercatat dan diserahkan ke SPM untuk disahkan.
 *  - Idempotent: `idempotency_key` + `request_hash` (ADR-0030). Key sama dengan
 *    payload sama → hasil tersimpan dikembalikan, tidak ada penulisan ulang.
 *    Key sama dengan payload BEDA → `IDEMPOTENCY_CONFLICT`.
 *  - Rollback penuh: SELURUH provisioning berjalan dalam SATU transaksi. Tidak
 *    ada tenant setengah jadi — bila satu langkah gagal, semuanya batal.
 *
 * DEF-01 — DIPUTUSKAN (ADR-0042 §1, 2026-12-15). Tabel COA, periode akuntansi,
 * mapping akun, dan warehouse BELUM ADA di R0 (baru di R1a). Karena itu
 * kriteria provisioning dipecah:
 *
 *   R0 membuktikan idempotensi pada artefak yang tabelnya ADA:
 *     tenant, company, tenant_membership, company_membership, role,
 *     role_assignment, storefront, storefront_domain, document_sequence,
 *     module_settings, config_parameters.
 *
 *   R1a membuktikan sisanya (COA, periode, mapping, warehouse IN_TRANSIT).
 *
 * Modul ini TIDAK menebak isi tabel yang belum ada.
 */
import { PLATFORM_DOMAIN } from '../storefront/domains.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError, conflict, idempotencyConflict, requestHash } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import { MODULE_DEFINITIONS } from '../registry/modules.js';
import { PARAMETER_DEFINITIONS } from '../registry/parameters.js';
import { TENANT_ROLE_TEMPLATES } from '../rbac/catalog.generated.js';
import { ensureDocumentSequence } from './sequence.js';
import { ensureCompanyWarehouses } from '../inventory/warehouses-provision.js';
import {
  assertTenantProvisioningAllowed,
  ensureCompanyAccounting,
} from '../accounting/provision.js';

export interface ProvisionTenantInput {
  readonly idempotencyKey: string;
  readonly slug: string;
  readonly tenantName: string;
  readonly planCode: string;
  readonly company: {
    readonly legalName: string;
    readonly displayName: string;
    readonly baseCurrency?: string;
    readonly timezone?: string;
    readonly fiscalYearStartMonth?: number;
  };
  readonly owner: {
    readonly userId: string;
  };
  readonly storefront: {
    readonly name: string;
    readonly subdomain: string;
  };
  readonly correlationId: string;
}

export interface ProvisionTenantResult {
  readonly tenantId: string;
  readonly companyId: string;
  readonly storefrontId: string;
  readonly domainId: string;
  readonly roleIds: Readonly<Record<string, string>>;
  readonly replayed: boolean;
}

/**
 * Namespace UUID tetap untuk ID deterministik (DEF-08). SPM menerima
 * `tenant_id` UUID deterministik dipertahankan untuk R0 sebagai utang teknis.
 * Nilainya TIDAK boleh berubah: mengubahnya berarti tenant yang sama mendapat
 * ID berbeda pada provisioning ulang.
 */
const SOLVA_NAMESPACE = '6f1c2a4e-8b3d-5f70-9a21-4c8e7d0b1f35';

/** UUIDv5 (SHA-1, RFC 4122) — deterministik dari namespace + nama. */
export function uuidv5(name: string, namespace = SOLVA_NAMESPACE): string {
  const namespaceBytes = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1').update(namespaceBytes).update(name, 'utf8').digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Dokumen yang butuh sequence di R0 (yang tabelnya ada). */
const DOCUMENT_SEQUENCES: readonly { docType: string; prefix: string }[] = [
  { docType: 'SALES_ORDER', prefix: 'SO-' },
  { docType: 'INVOICE', prefix: 'INV-' },
  { docType: 'PAYMENT', prefix: 'PAY-' },
  { docType: 'JOURNAL', prefix: 'JE-' },
];

function periodKeyFor(date: Date): string {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Jalankan provisioning. Satu transaksi, satu idempotency record.
 */
export async function provisionTenant(
  pool: Pool,
  input: ProvisionTenantInput,
): Promise<ProvisionTenantResult> {
  const payloadForHash = {
    slug: input.slug,
    tenantName: input.tenantName,
    planCode: input.planCode,
    company: input.company,
    owner: input.owner,
    storefront: input.storefront,
  };
  const hash = requestHash(payloadForHash);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Idempotency — kunci dikunci lebih dulu supaya dua permintaan paralel
    //    dengan key sama tidak berjalan bersamaan.
    const { rows: existing } = await client.query<{
      id: string;
      request_hash: string;
      status: string;
      response_body: ProvisionTenantResult | null;
    }>(
      `SELECT id, request_hash, status, response_body
         FROM idempotency_records
        WHERE operation = 'provisioning.tenant' AND idempotency_key = $1
        FOR UPDATE`,
      [input.idempotencyKey],
    );

    const record = existing[0];
    if (record !== undefined) {
      if (record.request_hash !== hash) {
        await client.query('ROLLBACK');
        throw idempotencyConflict(input.correlationId);
      }
      if (record.status === 'COMPLETED' && record.response_body !== null) {
        await client.query('ROLLBACK');
        return { ...record.response_body, replayed: true };
      }
      if (record.status === 'IN_PROGRESS') {
        await client.query('ROLLBACK');
        throw conflict(input.correlationId, 'Provisioning dengan key ini sedang berjalan');
      }
    }

    const tenantId = uuidv5(`tenant:${input.slug}`);
    const companyId = uuidv5(`company:${input.slug}`);
    const storefrontId = uuidv5(`storefront:${input.slug}`);
    const domainId = uuidv5(`domain:${input.slug}`);

    // 2. Plan harus ada. Tidak ada plan default yang dikarang di sini.
    //    Diperiksa SEBELUM idempotency record ditulis: record mereferensikan
    //    company_id, dan company belum ada pada titik ini.
    const { rows: plans } = await client.query<{ id: string }>(
      `SELECT id FROM plans WHERE code = $1 AND status = 'ACTIVE'`,
      [input.planCode],
    );
    const plan = plans[0];
    if (plan === undefined) {
      throw new AppError(
        'VALIDATION_FAILED',
        `Plan tidak ditemukan atau tidak ACTIVE: ${input.planCode}`,
        input.correlationId,
        { fieldErrors: { planCode: ['Plan tidak ditemukan atau tidak ACTIVE'] } },
      );
    }

    // 2b. Gerbang tenant kedua (3.1.15.11, DEF-R1A-30): tenant baru ditolak selama
    //     versi kebijakan posting aktif belum direview akuntan.
    await assertTenantProvisioningAllowed(client, input.slug, input.correlationId);

    // 3. Tenant — idempotent lewat ON CONFLICT (slug).
    const { rows: tenants } = await client.query<{ created: boolean }>(
      `INSERT INTO tenants (id, slug, name, plan_id, status, deployment_mode)
       VALUES ($1, $2, $3, $4, 'ACTIVE', 'SAAS_SHARED')
       ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, updated_at = now()
       RETURNING (xmax = 0) AS created`,
      [tenantId, input.slug, input.tenantName, plan.id],
    );

    // 4. Company — harus ada sebelum idempotency record (FK company_id).
    await client.query(
      `INSERT INTO companies
         (id, tenant_id, legal_name, display_name, base_currency, timezone,
          fiscal_year_start_month, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE', $8)
       ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = now()`,
      [
        companyId,
        tenantId,
        input.company.legalName,
        input.company.displayName,
        input.company.baseCurrency ?? 'IDR',
        input.company.timezone ?? 'Asia/Jakarta',
        input.company.fiscalYearStartMonth ?? 1,
        input.owner.userId,
      ],
    );

    // 5. Idempotency record — setelah tenant & company ada, supaya FK sah.
    if (record === undefined) {
      await client.query(
        `INSERT INTO idempotency_records
           (id, tenant_id, company_id, operation, idempotency_key, request_hash,
            status, locked_until, expires_at)
         VALUES (gen_random_uuid(), $1, $2, 'provisioning.tenant', $3, $4,
                 'IN_PROGRESS', now() + interval '5 minutes', now() + interval '24 hours')`,
        [tenantId, companyId, input.idempotencyKey, hash],
      );
    } else {
      await client.query(
        `UPDATE idempotency_records
            SET status = 'IN_PROGRESS', locked_until = now() + interval '5 minutes', updated_at = now()
          WHERE id = $1`,
        [record.id],
      );
    }

    // 5. Membership owner.
    await client.query(
      `INSERT INTO tenant_memberships (id, tenant_id, user_id, status, created_by)
       VALUES (gen_random_uuid(), $1, $2, 'ACTIVE', $3)
       ON CONFLICT (tenant_id, user_id) DO NOTHING`,
      [tenantId, input.owner.userId, input.owner.userId],
    );
    await client.query(
      `INSERT INTO company_memberships (id, tenant_id, company_id, user_id, status, created_by)
       VALUES (gen_random_uuid(), $1, $2, $3, 'ACTIVE', $4)
       ON CONFLICT (tenant_id, company_id, user_id) DO NOTHING`,
      [tenantId, companyId, input.owner.userId, input.owner.userId],
    );

    // 6. Role template + permission-nya + assignment OWNER.
    // Template dan permission-nya berasal dari matriks (05-matriks-permission.md,
    // dihasilkan ke `catalog.generated.ts`) — uji P-01.
    //
    // Batas yang diterima R0 (review PR #82): provisioning hanya MENAMBAH
    // permission template yang belum ada (`ON CONFLICT DO NOTHING`). Permission
    // yang dihapus dari matriks TIDAK dicabut dari tenant yang sudah ada, dan
    // role template lama di luar matriks tidak dihapus. Perubahan matriks yang
    // mengurangi hak wajib membawa migrasi data sendiri.
    const roleIds: Record<string, string> = {};
    for (const template of TENANT_ROLE_TEMPLATES) {
      const { rows: stored } = await client.query<{ id: string }>(
        `INSERT INTO roles (id, tenant_id, key, name, is_template, is_system, created_by)
         VALUES ($1, $2, $3, $4, true, true, $5)
         ON CONFLICT (tenant_id, key) DO UPDATE SET name = EXCLUDED.name, updated_at = now()
         RETURNING id`,
        [
          uuidv5(`role:${input.slug}:${template.key}`),
          tenantId,
          template.key,
          template.name,
          input.owner.userId,
        ],
      );
      const roleId = stored[0]?.id;
      if (roleId === undefined) {
        throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', input.correlationId);
      }
      roleIds[template.key] = roleId;
      await client.query(
        `INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope, created_by)
         SELECT gen_random_uuid(), $1, $2, g.permission_key, g.scope, $5
           FROM unnest($3::text[], $4::text[]) AS g(permission_key, scope)
         ON CONFLICT (role_id, permission_key, scope) DO NOTHING`,
        [
          tenantId,
          roleId,
          template.permissions.map((p) => p.permissionKey),
          template.permissions.map((p) => p.scope),
          input.owner.userId,
        ],
      );
    }

    const ownerRoleId = roleIds['OWNER'];
    if (ownerRoleId === undefined) {
      throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', input.correlationId);
    }
    // Owner memegang rolenya di seluruh tenant (DEC-R1A-123); data company tetap butuh
    // keanggotaan company. NOT EXISTS membuat provisioning ulang tidak menggandakannya.
    await client.query(
      `INSERT INTO role_assignments
         (id, tenant_id, company_id, user_id, role_id, scope_type, granted_by, created_by)
       SELECT gen_random_uuid(), $1, NULL, $2, $3, 'TENANT', $2, $2
        WHERE NOT EXISTS (
          SELECT 1 FROM role_assignments
           WHERE tenant_id = $1 AND user_id = $2 AND role_id = $3
             AND scope_type = 'TENANT' AND revoked_at IS NULL
        )`,
      [tenantId, input.owner.userId, ownerRoleId],
    );

    // 7. Channel + storefront + domain.
    const channelId = uuidv5(`channel:${input.slug}:web`);
    await client.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, status, created_by)
       VALUES ($1, $2, $3, 'WEBSITE', 'Website', 'ACTIVE', $4)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING`,
      [channelId, tenantId, companyId, input.owner.userId],
    );
    await client.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = now()`,
      [storefrontId, tenantId, companyId, channelId, input.storefront.name, input.owner.userId],
    );

    // 7a. Channel MANUAL + storefront internal "Order manual" tanpa domain (kontrak R1a
    //     `10` §7.3, DEC-R1A-34). Idempotent lewat kunci unik code dan indeks unik kind.
    await client.query(
      `INSERT INTO channels (id, tenant_id, company_id, code, name, status, created_by)
       VALUES ($1, $2, $3, 'MANUAL', 'Order manual', 'ACTIVE', $4)
       ON CONFLICT (tenant_id, company_id, code) DO NOTHING`,
      [uuidv5(`channel:${input.slug}:manual`), tenantId, companyId, input.owner.userId],
    );
    await client.query(
      `INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name, status, kind,
          created_by)
       SELECT $1, $2, $3, ch.id, 'Order manual', 'ACTIVE', 'MANUAL_ORDER', $4
         FROM channels ch
        WHERE ch.tenant_id = $2 AND ch.company_id = $3 AND ch.code = 'MANUAL'
       ON CONFLICT (tenant_id, company_id) WHERE kind = 'MANUAL_ORDER' DO NOTHING`,
      [uuidv5(`storefront:${input.slug}:manual`), tenantId, companyId, input.owner.userId],
    );

    const domain = `${input.storefront.subdomain}.${PLATFORM_DOMAIN}`;
    // `storefront_domains_active_ck` menuntut `activated_at` terisi bila status
    // ACTIVE. Subdomain platform dianggap sudah terverifikasi saat provisioning.
    await client.query(
      `INSERT INTO storefront_domains
         (id, tenant_id, company_id, storefront_id, domain, domain_type, status,
          is_primary, verified_at, activated_at, created_by)
       VALUES ($1, $2, $3, $4, $5, 'PLATFORM_SUBDOMAIN', 'ACTIVE', true, now(), now(), $6)
       ON CONFLICT (storefront_id, domain) DO UPDATE SET updated_at = now()`,
      [domainId, tenantId, companyId, storefrontId, domain, input.owner.userId],
    );

    // 7b. Gudang struktural: IN_TRANSIT + MAIN default (kontrak R1a `04` §7,
    //     DEF-R1A-17). Idempotent; constraint trigger lokasi default diperiksa
    //     saat COMMIT di bawah.
    await ensureCompanyWarehouses(client, {
      tenantId,
      companyId,
      createdBy: input.owner.userId,
    });

    // 7c. Akuntansi: COA Lampiran B, kas/bank, mapping wajib, periode (kontrak R1a
    //     `06` §6). Idempotent; fungsi SQL yang sama dengan backfill 0012.
    await ensureCompanyAccounting(client, {
      tenantId,
      companyId,
      createdBy: input.owner.userId,
    });

    // 8. Sequence dokumen — idempotent, tidak menurunkan next_value.
    const periodKey = periodKeyFor(new Date());
    for (const sequence of DOCUMENT_SEQUENCES) {
      await ensureDocumentSequence(client, {
        tenantId,
        companyId,
        docType: sequence.docType,
        periodKey,
        prefix: sequence.prefix,
        createdBy: input.owner.userId,
      });
    }

    // 9. Module settings — hanya modul yang rilisnya sudah lewat R0 dan
    //    default-nya ACTIVE. Modul R1a+ dibiarkan memakai default definisinya.
    for (const definition of MODULE_DEFINITIONS) {
      if (definition.defaultState !== 'ACTIVE') continue;
      await client.query(
        `INSERT INTO module_settings (id, tenant_id, company_id, module_key, state, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, 'ACTIVE', $4)
         ON CONFLICT (tenant_id, company_id, module_key) DO NOTHING`,
        [tenantId, companyId, definition.moduleKey, input.owner.userId],
      );
    }

    // 10. Config parameter — hanya yang punya default non-null dan scope COMPANY.
    for (const definition of PARAMETER_DEFINITIONS) {
      if (definition.scope !== 'COMPANY' || definition.defaultValue === null) continue;
      await client.query(
        `INSERT INTO config_parameters
           (id, tenant_id, company_id, parameter_key, value, version, created_by)
         VALUES (gen_random_uuid(), $1, $2, $3, $4::jsonb, 1, $5)
         ON CONFLICT (tenant_id, company_id, storefront_id, parameter_key) DO NOTHING`,
        [
          tenantId,
          companyId,
          definition.parameterKey,
          JSON.stringify(definition.defaultValue),
          input.owner.userId,
        ],
      );
    }

    const result: ProvisionTenantResult = {
      tenantId,
      companyId,
      storefrontId,
      domainId,
      roleIds,
      replayed: false,
    };

    // 10b. Audit tingkat tenant (`16` §2.2): hanya saat tenant benar-benar dibuat. Menjalankan
    //      ulang, juga untuk tenant dari sebelum rilis ini, tidak menulis riwayat baru.
    if (tenants[0]?.created === true) {
      await writeAudit(client, {
        tenantId,
        companyId: null,
        actorType: 'PLATFORM_OPERATOR',
        actorId: null,
        action: 'tenant.provisioned',
        resourceType: 'tenant',
        resourceId: tenantId,
        after: { planCode: input.planCode },
        correlationId: input.correlationId,
      });
    }

    // 11. Tutup idempotency record — dalam transaksi yang sama.
    await client.query(
      `UPDATE idempotency_records
          SET status = 'COMPLETED', response_status = 200, response_body = $2::jsonb,
              resource_type = 'tenant', resource_id = $3, locked_until = NULL, updated_at = now()
        WHERE operation = 'provisioning.tenant' AND idempotency_key = $1`,
      [input.idempotencyKey, JSON.stringify(result), tenantId],
    );

    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    // Subdomain dipakai toko lain (`19` §1): jangan teruskan galat constraint mentah.
    if ((error as { constraint?: string }).constraint === 'storefront_domains_claimed_uq') {
      throw conflict(input.correlationId, 'Subdomain sudah dipakai toko lain');
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Verifikasi bahwa tenant benar-benar utuh — dipakai CLI setelah provisioning
 * dan oleh test. Mengembalikan daftar artefak yang hilang (kosong = utuh).
 */
export async function verifyProvisionedTenant(
  client: PoolClient,
  tenantId: string,
): Promise<string[]> {
  const missing: string[] = [];
  const checks: readonly { label: string; sql: string }[] = [
    { label: 'tenant', sql: 'SELECT 1 FROM tenants WHERE id = $1' },
    { label: 'company', sql: 'SELECT 1 FROM companies WHERE tenant_id = $1' },
    { label: 'tenant_membership', sql: 'SELECT 1 FROM tenant_memberships WHERE tenant_id = $1' },
    { label: 'company_membership', sql: 'SELECT 1 FROM company_memberships WHERE tenant_id = $1' },
    { label: 'roles', sql: 'SELECT 1 FROM roles WHERE tenant_id = $1' },
    // DEC-R1A-123: minimal satu Owner aktif di seluruh tenant.
    {
      label: 'owner_tenant_assignment',
      sql: `SELECT 1 FROM role_assignments ra
              JOIN roles r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
             WHERE ra.tenant_id = $1 AND r.key = 'OWNER' AND ra.scope_type = 'TENANT'
               AND ra.revoked_at IS NULL`,
    },
    { label: 'storefront', sql: 'SELECT 1 FROM storefronts WHERE tenant_id = $1' },
    {
      label: 'storefront_manual_order',
      sql: `SELECT 1 WHERE NOT EXISTS (
              SELECT 1 FROM companies c WHERE c.tenant_id = $1 AND NOT EXISTS (
                SELECT 1 FROM storefronts s
                 WHERE s.tenant_id = c.tenant_id AND s.company_id = c.id
                   AND s.kind = 'MANUAL_ORDER'))`,
    },
    { label: 'storefront_domain', sql: 'SELECT 1 FROM storefront_domains WHERE tenant_id = $1' },
    { label: 'document_sequence', sql: 'SELECT 1 FROM document_sequences WHERE tenant_id = $1' },
    { label: 'module_settings', sql: 'SELECT 1 FROM module_settings WHERE tenant_id = $1' },
    { label: 'config_parameters', sql: 'SELECT 1 FROM config_parameters WHERE tenant_id = $1' },
    // R1a S3a (kontrak R1a `04` §7): setiap company punya IN_TRANSIT dan gudang
    // fisik default, masing-masing dengan lokasi default ACTIVE.
    {
      label: 'warehouse_in_transit',
      sql: `SELECT 1 WHERE NOT EXISTS (
              SELECT 1 FROM companies c WHERE c.tenant_id = $1 AND NOT EXISTS (
                SELECT 1 FROM warehouses w JOIN warehouse_locations l
                  ON l.tenant_id = w.tenant_id AND l.company_id = w.company_id
                 AND l.warehouse_id = w.id AND l.is_default AND l.is_system AND l.status = 'ACTIVE'
               WHERE w.tenant_id = c.tenant_id AND w.company_id = c.id
                 AND w.warehouse_type = 'IN_TRANSIT'))`,
    },
    {
      label: 'warehouse_default',
      sql: `SELECT 1 WHERE NOT EXISTS (
              SELECT 1 FROM companies c WHERE c.tenant_id = $1 AND NOT EXISTS (
                SELECT 1 FROM warehouses w JOIN warehouse_locations l
                  ON l.tenant_id = w.tenant_id AND l.company_id = w.company_id
                 AND l.warehouse_id = w.id AND l.is_default AND l.status = 'ACTIVE'
               WHERE w.tenant_id = c.tenant_id AND w.company_id = c.id
                 AND w.warehouse_type = 'PHYSICAL' AND w.is_default))`,
    },
    // R1a S6a (kontrak R1a `06` §6): setiap company punya COA, periode pertama, dan
    // semua purpose wajib R1a terpetakan.
    {
      label: 'accounting',
      sql: `SELECT 1 WHERE NOT EXISTS (
              SELECT 1 FROM companies c WHERE c.tenant_id = $1 AND (
                c.first_period_start IS NULL
                OR NOT EXISTS (SELECT 1 FROM accounting_periods p
                                WHERE p.tenant_id = c.tenant_id AND p.company_id = c.id
                                  AND p.start_date = c.first_period_start)
                OR EXISTS (SELECT 1 FROM accounting_purposes() x
                            WHERE x.required_r1a AND x.purpose <> 'BANK' AND NOT EXISTS (
                              SELECT 1 FROM account_mappings m
                               WHERE m.tenant_id = c.tenant_id AND m.company_id = c.id
                                 AND m.purpose = x.purpose AND m.warehouse_id IS NULL
                                 AND m.valid_to IS NULL))
                OR (SELECT count(*) FROM accounts a
                     WHERE a.tenant_id = c.tenant_id AND a.company_id = c.id AND a.template_code IS NOT NULL)
                   < (SELECT count(*) FROM accounting_coa_template())
                OR NOT EXISTS (SELECT 1 FROM account_mappings m
                                WHERE m.tenant_id = c.tenant_id AND m.company_id = c.id
                                  AND m.purpose = 'BANK' AND m.valid_to IS NULL)))`,
    },
  ];

  for (const check of checks) {
    const { rows } = await client.query(check.sql, [tenantId]);
    if (rows.length === 0) missing.push(check.label);
  }
  return missing;
}

export { randomUUID };
