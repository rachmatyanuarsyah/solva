/**
 * Konteks server — R0-11 (FR-017), `03-kontrak-trpc.md` §2.1 + §3.
 *
 * Tujuh langkah pemeriksaan, BERURUTAN, gagal-tertutup:
 *
 *   1. session ada & belum kedaluwarsa & belum dicabut   → UNAUTHORIZED
 *   2. audience cocok dengan builder                     → FORBIDDEN
 *   3. membership tenant ACTIVE                          → FORBIDDEN
 *   4. tenant ACTIVE                                     → TENANT_SUSPENDED
 *   4b. MFA terpenuhi bila role mewajibkannya (ADR-0049) → FORBIDDEN + reason
 *   5. company milik tenant                              → FORBIDDEN
 *   6. membership company ACTIVE                         → FORBIDDEN
 *   7. permission + scope                                → FORBIDDEN
 *
 * Langkah 5 dan 6 SENGAJA terpisah dan keduanya wajib. Itu inti kriteria [K]
 * "isolasi company": user dengan membership tenant sah tetapi tanpa
 * `company_memberships` untuk Company A harus ditolak, walaupun `tenant_id`-nya
 * benar dan RLS meloloskannya. RLS memfilter BARIS, bukan HAK (ADR-0029).
 *
 * Urutan 3 sebelum 4 juga mengikat: bila status tenant diperiksa lebih dulu,
 * non-anggota menerima TENANT_SUSPENDED dan bisa menyimpulkan status tenant
 * yang bukan miliknya. Dengan urutan ini non-anggota selalu menerima FORBIDDEN
 * yang seragam (T-16).
 *
 * `tenantId`/`companyId` TIDAK PERNAH dibaca dari payload. `resolveContext`
 * hanya menerima `sessionToken` + `requestedCompanyId` (header/route), dan
 * `requestedCompanyId` diverifikasi terhadap `company_memberships` — bukan
 * dipercaya. `stripContextFields` membuang field itu dari input sebelum
 * validasi, sesuai §1.1: dibuang, bukan ditolak (menolak membocorkan bahwa
 * field itu bermakna).
 */
import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError, forbidden } from '@solva/shared';
import {
  MFA_ENROLLMENT_REQUIRED_REASON,
  MFA_REQUIRED_ROLE_KEYS,
  MFA_VERIFICATION_REQUIRED_REASON,
} from '../auth/identity.js';
import { loadActorGrants, type ActorGrants } from '../rbac/enforce.js';
import { scopeCovers, type PermissionGrant, type PermissionScope } from '../rbac/scope.js';

export type Audience = 'STAFF' | 'CUSTOMER' | 'PLATFORM';

/** Builder konteks — `03-kontrak-trpc.md` §2. */
export type ContextBuilder = 'storefront' | 'customer' | 'tenant' | 'company' | 'platform';

export interface RequestContext {
  readonly correlationId: string;
  readonly audience: Audience;
  readonly userId: string | null;
  readonly tenantId: string | null;
  readonly companyId: string | null;
  readonly storefrontId: string | null;
  readonly customerAccountId: string | null;
  readonly permissions: ReadonlySet<string>;
  readonly platformRoles: ReadonlySet<string>;
  readonly mfaSatisfied: boolean;
  /** HMAC alamat IP dan user agent permintaan HTTP, untuk audit (`16` §2.1). */
  readonly client?: { readonly ipHash: string; readonly userAgentHash: string | null };
}

/**
 * Sumber data konteks. Abstraksi ini ada supaya urutan langkah bisa diuji
 * tanpa database, DAN supaya ketergantungan yang belum ada bisa dinyatakan
 * eksplisit (lihat `TODO-DEF-19` di bawah) alih-alih dikarang.
 */
export interface ContextRepository {
  /** Langkah 1. `null` = tidak ada session yang cocok. */
  findSessionByTokenHash(tx: PoolClient, tokenHash: string): Promise<SessionRow | null>;
  /** Langkah 3. */
  findTenantMembership(
    tx: PoolClient,
    tenantId: string,
    userId: string,
  ): Promise<{ status: string } | null>;
  /** Langkah 4. */
  findTenantStatus(tx: PoolClient, tenantId: string): Promise<string | null>;
  /** Langkah 4b (ADR-0049). Dibaca sebelum konteks company dipasang. */
  findMfaStatus(tx: PoolClient, tenantId: string, userId: string): Promise<MfaStatus>;
  /** Langkah 5. */
  findCompanyInTenant(
    tx: PoolClient,
    tenantId: string,
    companyId: string,
  ): Promise<{ status: string } | null>;
  /** Langkah 6. */
  findCompanyMembership(
    tx: PoolClient,
    tenantId: string,
    companyId: string,
    userId: string,
  ): Promise<{ status: string } | null>;
  /** Langkah 7 (platform). */
  findPlatformRoles(tx: PoolClient, userId: string): Promise<readonly string[]>;
}

export interface MfaStatus {
  /** Memegang role wajib MFA lewat assignment aktif apa pun di tenant ini. */
  readonly required: boolean;
  readonly enrolled: boolean;
}

export interface SessionRow {
  readonly id: string;
  readonly userId: string;
  readonly audience: Audience;
  readonly tenantId: string | null;
  readonly companyId: string | null;
  readonly storefrontId: string | null;
  readonly mfaSatisfied: boolean;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
}

export interface ResolveContextInput {
  readonly builder: ContextBuilder;
  readonly correlationId: string;
  /** Token mentah dari cookie. Di-hash di sini; hash-nya yang dicari. */
  readonly sessionToken: string | null;
  /** Header `X-Company-Id` / parameter route. Diverifikasi, tidak dipercaya. */
  readonly requestedCompanyId?: string | null;
  /** Permission yang diminta procedure, bila ada (langkah 7). */
  readonly requiredPermission?: { readonly key: string; readonly scope: PermissionScope } | null;
  /** Hanya untuk procedure yang dikecualikan ADR-0049 §3. */
  readonly allowMfaPending?: boolean;
}

/** Builder → audience yang sah. `storefront`/`customer` = CUSTOMER. */
const BUILDER_AUDIENCE: Readonly<Record<ContextBuilder, Audience>> = {
  storefront: 'CUSTOMER',
  customer: 'CUSTOMER',
  tenant: 'STAFF',
  company: 'STAFF',
  platform: 'PLATFORM',
};

/** Builder yang menuntut konteks company (langkah 5 & 6 wajib berjalan). */
const COMPANY_BUILDERS: ReadonlySet<ContextBuilder> = new Set(['company']);

/**
 * Field yang tidak pernah dibaca dari payload. Dibuang sebelum validasi.
 * Daftar ini sengaja eksplisit: `tenantId` dan `companyId` adalah dua yang
 * disebut kontrak, `tenant_id`/`company_id` adalah bentuk snake_case yang
 * muncul bila klien menyalin dari respons API.
 */
const CONTEXT_FIELDS = ['tenantId', 'companyId', 'tenant_id', 'company_id'] as const;

/**
 * Buang field konteks dari input. Tidak melempar: §1.1 menetapkan nilainya
 * DIBUANG, bukan ditolak. Menolak akan memberi tahu klien bahwa field itu
 * bermakna — informasi yang tidak perlu ia punya.
 */
export function stripContextFields<T extends Record<string, unknown>>(input: T): Omit<T, never> {
  const copy: Record<string, unknown> = { ...input };
  for (const field of CONTEXT_FIELDS) {
    delete copy[field];
  }
  return copy as Omit<T, never>;
}

/** Satu pesan, satu kode, untuk "company tidak ada" DAN "bukan anggota". */
const COMPANY_FORBIDDEN_MESSAGE = 'Tidak berhak atas company ini';

function unauthorized(correlationId: string): AppError {
  return new AppError('UNAUTHORIZED', 'Sesi tidak sah atau sudah berakhir', correlationId);
}

function tenantSuspended(correlationId: string): AppError {
  return new AppError('TENANT_SUSPENDED', 'Tenant tidak aktif', correlationId);
}

/**
 * Jalankan tujuh langkah. Setiap langkah yang gagal MELEMPAR; langkah
 * berikutnya tidak dijalankan. Itu yang membuat kode error bisa diandalkan
 * klien.
 */
export async function resolveContext(
  tx: PoolClient,
  repo: ContextRepository,
  input: ResolveContextInput,
): Promise<RequestContext> {
  const { correlationId, builder } = input;

  // --- Langkah 1: session ada, belum kedaluwarsa, belum dicabut ------------
  if (input.sessionToken === null || input.sessionToken.trim() === '') {
    throw unauthorized(correlationId);
  }
  const tokenHash = hashSessionToken(input.sessionToken);
  const session = await repo.findSessionByTokenHash(tx, tokenHash);
  if (session === null) throw unauthorized(correlationId);
  if (session.revokedAt !== null) throw unauthorized(correlationId);
  if (session.expiresAt.getTime() <= Date.now()) throw unauthorized(correlationId);

  // --- Langkah 2: audience cocok dengan builder ---------------------------
  const expectedAudience = BUILDER_AUDIENCE[builder];
  if (session.audience !== expectedAudience) {
    throw forbidden(correlationId, 'Sesi ini tidak berlaku untuk konteks tersebut');
  }

  // --- Langkah 3: membership tenant ACTIVE --------------------------------
  // PLATFORM tidak punya tenant; langkah 3–6 dilewati HANYA untuk builder
  // platform, dan itu bukan fallback: `sessions_platform_scope_ck` menjamin
  // session PLATFORM tidak membawa tenant/company sama sekali.
  if (builder === 'platform') {
    const platformRoles = await repo.findPlatformRoles(tx, session.userId);
    if (platformRoles.length === 0) {
      throw forbidden(correlationId, 'Tidak ada role platform aktif');
    }
    return {
      correlationId,
      audience: 'PLATFORM',
      userId: session.userId,
      tenantId: null,
      companyId: null,
      storefrontId: null,
      customerAccountId: null,
      permissions: new Set<string>(),
      platformRoles: new Set(platformRoles),
      mfaSatisfied: session.mfaSatisfied,
    };
  }

  const tenantId = session.tenantId;
  if (tenantId === null) throw forbidden(correlationId, 'Sesi tidak terikat tenant');

  // ADR-0044: langkah 3–7 membaca tabel ber-RLS (membership, role). Tenant
  // diambil dari baris session (server), BUKAN dari input klien, lalu dipasang
  // sebagai SET LOCAL di transaksi pemanggil. WAJIB dipanggil di dalam BEGIN:
  // di luar transaksi `is_local = true` tidak bertahan ke query berikutnya.
  await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);

  const tenantMembership = await repo.findTenantMembership(tx, tenantId, session.userId);
  if (tenantMembership === null || tenantMembership.status !== 'ACTIVE') {
    throw forbidden(correlationId, 'Bukan anggota aktif tenant ini');
  }

  // --- Langkah 4: tenant ACTIVE -------------------------------------------
  const tenantStatus = await repo.findTenantStatus(tx, tenantId);
  if (tenantStatus === null) throw forbidden(correlationId, 'Bukan anggota aktif tenant ini');
  if (tenantStatus !== 'ACTIVE') throw tenantSuspended(correlationId);

  // --- Langkah 4b: MFA wajib (ADR-0049) ------------------------------------
  if (!session.mfaSatisfied && input.allowMfaPending !== true) {
    const mfa = await repo.findMfaStatus(tx, tenantId, session.userId);
    if (mfa.required) {
      throw new AppError(
        'FORBIDDEN',
        mfa.enrolled
          ? 'Masuk ulang dengan kode autentikator untuk melanjutkan'
          : 'Aktifkan MFA untuk melanjutkan',
        correlationId,
        {
          reason: mfa.enrolled ? MFA_VERIFICATION_REQUIRED_REASON : MFA_ENROLLMENT_REQUIRED_REASON,
        },
      );
    }
  }

  // --- Langkah 5 & 6: company milik tenant, lalu membership company -------
  let companyId: string | null = null;
  if (COMPANY_BUILDERS.has(builder)) {
    const requested = input.requestedCompanyId ?? null;
    if (requested === null || requested.trim() === '') {
      // companyProcedure tanpa company = konteks tidak lengkap. Gagal tertutup.
      throw forbidden(correlationId, COMPANY_FORBIDDEN_MESSAGE);
    }

    // Langkah 5 — company milik tenant. Pesan SAMA dengan langkah 6 (§2.2).
    const company = await repo.findCompanyInTenant(tx, tenantId, requested);
    if (company === null) throw forbidden(correlationId, COMPANY_FORBIDDEN_MESSAGE);

    // Langkah 6 — membership company ACTIVE. Terpisah, dan wajib.
    const companyMembership = await repo.findCompanyMembership(
      tx,
      tenantId,
      requested,
      session.userId,
    );
    if (companyMembership === null || companyMembership.status !== 'ACTIVE') {
      throw forbidden(correlationId, COMPANY_FORBIDDEN_MESSAGE);
    }

    if (company.status !== 'ACTIVE') throw forbidden(correlationId, COMPANY_FORBIDDEN_MESSAGE);
    companyId = requested;
  }

  // --- Langkah 7: permission + scope --------------------------------------
  // Konteks company diteruskan ke perakit grant: `05-matriks-permission.md` §1
  // menuntut assignment difilter terhadap scope yang mencakup konteks, jadi
  // penugasan COMPANY di Company A tidak boleh berlaku di Company B.
  const actor: ActorGrants = await loadActorGrants(tx, tenantId, session.userId, {
    companyId,
  });
  const permissions = new Set(actor.grants.map((grant) => `${grant.permissionKey}@${grant.scope}`));

  if (input.requiredPermission !== undefined && input.requiredPermission !== null) {
    assertPermission(actor.grants, input.requiredPermission, correlationId);
  }

  return {
    correlationId,
    audience: session.audience,
    userId: session.userId,
    tenantId,
    companyId,
    storefrontId: session.storefrontId,
    customerAccountId: null,
    permissions,
    platformRoles: new Set<string>(),
    mfaSatisfied: session.mfaSatisfied,
  };
}

/**
 * Langkah 7. `scopeCovers` dipakai, bukan kesamaan: pemegang
 * `payment.recordReceipt@TENANT` boleh memanggil procedure yang menuntut
 * `@COMPANY`.
 */
export function assertPermission(
  grants: readonly PermissionGrant[],
  required: { readonly key: string; readonly scope: PermissionScope },
  correlationId: string,
): void {
  const held = grants.some(
    (grant) => grant.permissionKey === required.key && scopeCovers(grant.scope, required.scope),
  );
  if (!held) {
    throw forbidden(correlationId, 'Tidak berhak melakukan tindakan ini');
  }
}

/**
 * Hash token session. Bentuk hash HARUS sama dengan yang ditulis `auth`
 * (R0-09). Bila berbeda, setiap request akan UNAUTHORIZED — kegagalan yang
 * terlihat seperti "semua user logout", bukan seperti bug hash.
 *
 * TODO-DEF-19 — `ContextRepository` nyata (query `sessions` by `token_hash`,
 * `tenant_memberships`, `company_memberships`) BELUM ADA di `main` maupun di
 * PR #45. R0-11 karena itu TIDAK DAPAT DIVERIFIKASI end-to-end sampai
 * repository itu ada; yang dibuktikan di sini adalah URUTAN dan KODE ERROR
 * lewat repository palsu yang mencatat urutan pemanggilan.
 */
export function hashSessionToken(token: string): string {
  // SHA-256 heksadesimal. Sama dengan `sessions.token_hash` (text).
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * ADR-0049. `app.company_id` harus kosong: RLS menyembunyikan assignment company lain (dan
 * assignment TENANT) saat ia terisi.
 */
export async function findMfaStatus(
  tx: PoolClient,
  tenantId: string,
  userId: string,
): Promise<MfaStatus> {
  const { rows } = await tx.query<{ required: boolean; enrolled: boolean }>(
    `SELECT u.mfa_enrolled_at IS NOT NULL AS enrolled,
            EXISTS (SELECT 1 FROM role_assignments ra
                      JOIN roles r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
                     WHERE ra.tenant_id = $1 AND ra.user_id = u.id AND ra.revoked_at IS NULL
                       AND r.key = ANY($3)) AS required
       FROM users u WHERE u.id = $2`,
    [tenantId, userId, MFA_REQUIRED_ROLE_KEYS],
  );
  // Baris user tidak ada = tidak dapat dipastikan: gagal tertutup.
  return rows[0] ?? { required: true, enrolled: false };
}

/**
 * Bangun `ContextRepository` di atas `PoolClient` nyata. Dipakai begitu
 * `sessions`/membership tersedia; sampai itu, test memakai repository palsu.
 */
export function createSqlContextRepository(): ContextRepository {
  return {
    // ADR-0044: `sessions` ber-RLS per tenant, sedangkan langkah 1 terjadi
    // sebelum tenant diketahui. Fungsi SECURITY DEFINER read-only membaca satu
    // baris berdasarkan hash token, tanpa kolom rahasia.
    async findSessionByTokenHash(tx, tokenHash) {
      const { rows } = await tx.query<{
        id: string;
        user_id: string;
        audience: Audience;
        tenant_id: string | null;
        company_id: string | null;
        storefront_id: string | null;
        mfa_satisfied: boolean;
        expires_at: Date;
        revoked_at: Date | null;
      }>(
        `SELECT id, user_id, audience, tenant_id, company_id, storefront_id,
                mfa_satisfied, expires_at, revoked_at
           FROM auth_find_session($1)`,
        [tokenHash],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        userId: row.user_id,
        audience: row.audience,
        tenantId: row.tenant_id,
        companyId: row.company_id,
        storefrontId: row.storefront_id,
        mfaSatisfied: row.mfa_satisfied,
        expiresAt: row.expires_at,
        revokedAt: row.revoked_at,
      };
    },

    async findTenantMembership(tx, tenantId, userId) {
      const { rows } = await tx.query<{ status: string }>(
        `SELECT status FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, userId],
      );
      return rows[0] ?? null;
    },

    async findTenantStatus(tx, tenantId) {
      const { rows } = await tx.query<{ status: string }>(
        `SELECT status FROM tenants WHERE id = $1`,
        [tenantId],
      );
      return rows[0]?.status ?? null;
    },

    findMfaStatus,

    async findCompanyInTenant(tx, tenantId, companyId) {
      const { rows } = await tx.query<{ status: string }>(
        `SELECT status FROM companies WHERE tenant_id = $1 AND id = $2`,
        [tenantId, companyId],
      );
      return rows[0] ?? null;
    },

    async findCompanyMembership(tx, tenantId, companyId, userId) {
      const { rows } = await tx.query<{ status: string }>(
        `SELECT status FROM company_memberships
          WHERE tenant_id = $1 AND company_id = $2 AND user_id = $3`,
        [tenantId, companyId, userId],
      );
      return rows[0] ?? null;
    },

    async findPlatformRoles(tx, userId) {
      const { rows } = await tx.query<{ key: string }>(
        `SELECT pr.key
           FROM platform_role_assignments pra
           JOIN platform_roles pr ON pr.id = pra.platform_role_id
          WHERE pra.user_id = $1 AND pra.revoked_at IS NULL`,
        [userId],
      );
      return rows.map((row) => row.key);
    },
  };
}

/**
 * Jalankan handler di dalam SATU transaksi dengan `SET LOCAL` terpasang
 * (ADR-0029). Konteks di-set per transaksi, TIDAK di pool: `SET` level sesi
 * menempel pada koneksi dan bocor ke request berikutnya.
 *
 * `app.company_id` WAJIB di-set untuk `companyProcedure` — bila kosong, policy
 * company-scoped membaca seluruh tenant (ADR-0029 §2).
 */
export async function withResolvedContext<T>(
  pool: Pool,
  ctx: RequestContext,
  fn: (tx: PoolClient) => Promise<T>,
  /** `snapshot`: semua query membaca satu keadaan database. */
  isolation: 'default' | 'snapshot' = 'default',
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(
      isolation === 'snapshot' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN',
    );
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', ctx.tenantId ?? '']);
    await client.query('SELECT set_config($1, $2, true)', ['app.company_id', ctx.companyId ?? '']);
    await client.query('SELECT set_config($1, $2, true)', ['app.actor_id', ctx.userId ?? '']);
    await client.query('SELECT set_config($1, $2, true)', ['app.audience', ctx.audience]);
    await client.query('SELECT set_config($1, $2, true)', [
      'app.correlation_id',
      ctx.correlationId,
    ]);
    await client.query(
      `SELECT set_config('app.ip_hash', $1, true), set_config('app.user_agent_hash', $2, true)`,
      [ctx.client?.ipHash ?? '', ctx.client?.userAgentHash ?? ''],
    );
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
