/**
 * Penegakan RBAC — R0-10 (FR-016, FR-020) + ADR-0032.
 *
 * Modul ini TIDAK menyimpan state sendiri. Ia membaca `role_assignments` →
 * `role_permissions` yang sudah ada di migration 0001, lalu menegakkan lima
 * batas ADR-0032 di lapisan aplikasi.
 *
 * Kenapa di aplikasi, bukan RLS: ADR-0032 membandingkan DUA HIMPUNAN permission.
 * Itu bukan predikat baris; policy RLS tidak bisa menyatakannya. Yang bisa
 * ditegakkan database adalah bagian yang memang berbentuk data — permission
 * platform-only tidak bisa masuk role tenant (`role_permissions_platform_guard`,
 * FR-020) — dan itu sudah ada di migration 0001, tidak diubah di sini.
 *
 * Lima batas (ADR-0032 §1..§5):
 *  1a. Buat/ubah role: permission yang diminta ⊆ permission pembuat.
 *  1b. Tetapkan role: role yang ditetapkan tidak boleh melebihi pembuat.
 *  2.  Dibandingkan pada pasangan (permission_key, scope), bukan key saja.
 *  3.  OWNER dikecualikan HANYA untuk tenant-nya sendiri, tidak untuk platform.
 *  4.  Tidak ada kaskade surut.
 *  5.  Role is_system/is_template tidak bisa diubah permission-nya oleh non-OWNER.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden } from '@solva/shared';
import { grantsAreSubsetOf, type PermissionGrant, type PermissionScope } from './scope.js';

export interface ActorGrants {
  readonly userId: string;
  readonly tenantId: string;
  /** Pasangan (permission_key, scope) yang dimiliki aktor saat ini. */
  readonly grants: readonly PermissionGrant[];
  /** True bila aktor memegang role template OWNER di tenant ini. */
  readonly isOwner: boolean;
}

/**
 * Konteks aktif yang dipakai untuk memfilter assignment.
 *
 * `companyId` = company aktif hasil langkah 5/6 (`null` untuk konteks
 * tenant-level). `branchId`/`warehouseId` menyempitkan lebih jauh; keduanya
 * `null` di R0 karena konteks branch/warehouse belum ada.
 *
 * Sengaja WAJIB (bukan opsional): pemanggil yang lupa mengisi konteks harus
 * gagal saat kompilasi, bukan diam-diam menerima seluruh grant tenant.
 */
export interface ActorGrantContext {
  readonly companyId: string | null;
  readonly branchId?: string | null;
  readonly warehouseId?: string | null;
}

/**
 * Rakit permission efektif aktor dari assignment aktif.
 *
 * Dirakit ulang setiap panggilan — tidak di-cache lintas request (kontrak
 * `03-kontrak-trpc.md` §3: volume R0 belum sepadan dengan cache).
 *
 * `revoked_at IS NULL` adalah satu-satunya definisi "aktif"; tidak ada kolom
 * status terpisah yang bisa menyimpang darinya.
 *
 * FILTER SCOPE (temuan review PR #51). `05-matriks-permission.md` §1
 * menetapkan `allow = ∃ assignment aktif ... AND assignment.scope mencakup
 * resource`. Sebelum ini klausa itu tidak ada: `role_assignments.scope_type` /
 * `company_id` / `branch_id` / `warehouse_id` diabaikan, sehingga penugasan
 * ber-scope COMPANY di Company A menghasilkan grant yang sama saat konteks
 * Company B. Filter di bawah menutupnya:
 *
 *   - `TENANT`    → berlaku di seluruh tenant, termasuk lintas company.
 *   - `COMPANY`   → hanya bila `company_id` = company konteks.
 *   - `BRANCH`    → hanya bila company cocok DAN `branch_id` = branch konteks.
 *   - `WAREHOUSE` → hanya bila company cocok DAN `warehouse_id` = warehouse konteks.
 *
 * Gagal-tertutup: bila `companyId` konteks `null` (konteks tenant-level),
 * `ra.company_id = $3` bernilai NULL — bukan true — sehingga hanya assignment
 * `TENANT` yang lolos. Tidak ada assignment company yang bocor ke konteks
 * tenant-level, dan sebaliknya.
 */
export async function loadActorGrants(
  tx: PoolClient,
  tenantId: string,
  userId: string,
  context: ActorGrantContext,
): Promise<ActorGrants> {
  const { rows } = await tx.query<{
    permission_key: string;
    scope: PermissionScope;
    role_key: string;
  }>(
    `SELECT rp.permission_key, rp.scope, r.key AS role_key
       FROM role_assignments ra
       JOIN roles r
         ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
       JOIN role_permissions rp
         ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
      WHERE ra.tenant_id = $1
        AND ra.user_id = $2
        AND ra.revoked_at IS NULL
        AND (
          ra.scope_type = 'TENANT'
          OR (ra.scope_type = 'COMPANY' AND ra.company_id = $3)
          OR (ra.scope_type = 'BRANCH' AND ra.company_id = $3 AND ra.branch_id = $4)
          OR (ra.scope_type = 'WAREHOUSE' AND ra.company_id = $3 AND ra.warehouse_id = $5)
        )`,
    [tenantId, userId, context.companyId, context.branchId ?? null, context.warehouseId ?? null],
  );

  const grants: PermissionGrant[] = [];
  const seen = new Set<string>();
  let isOwner = false;
  for (const row of rows) {
    if (row.role_key === 'OWNER') isOwner = true;
    const key = `${row.permission_key}@${row.scope}`;
    if (seen.has(key)) continue;
    seen.add(key);
    grants.push({ permissionKey: row.permission_key, scope: row.scope });
  }

  return { userId, tenantId, grants, isOwner };
}

/**
 * Batas 1a — buat/ubah role.
 *
 * `OWNER` dikecualikan (batas 3) karena ia memang pemegang seluruh permission
 * di tenant-nya. Pengecualian ini TIDAK berlaku di konteks platform: fungsi ini
 * hanya menerima `tenantId`, dan role platform tidak hidup di `roles`.
 */
export function assertRolePermissionsWithinActor(
  actor: ActorGrants,
  requested: readonly PermissionGrant[],
  correlationId: string,
): void {
  if (actor.isOwner) return;

  const { allowed, excess } = grantsAreSubsetOf(requested, actor.grants);
  if (allowed) return;

  throw new AppError(
    'FORBIDDEN',
    'Role tidak boleh memuat permission yang tidak Anda miliki',
    correlationId,
    {
      // Aman ditampilkan: ini permission yang DIMINTA pemanggil sendiri,
      // bukan data tenant lain.
      reason: 'ROLE_EXCEEDS_ACTOR',
      excess: excess.map((grant) => `${grant.permissionKey}@${grant.scope}`),
    },
  );
}

/**
 * Batas 1b — tetapkan role.
 *
 * Role yang sah saat dibuat tetap menjadi jalan eskalasi bila ditetapkan oleh
 * orang yang lebih lemah. Karena itu permission role dibaca dari database
 * (bukan dari input pemanggil) dan dibandingkan dengan permission aktor.
 */
export async function assertCanAssignRole(
  tx: PoolClient,
  actor: ActorGrants,
  roleId: string,
  correlationId: string,
): Promise<void> {
  if (actor.isOwner) return;

  const { rows } = await tx.query<{ permission_key: string; scope: PermissionScope }>(
    `SELECT permission_key, scope
       FROM role_permissions
      WHERE tenant_id = $1 AND role_id = $2`,
    [actor.tenantId, roleId],
  );

  const roleGrants: PermissionGrant[] = rows.map((row) => ({
    permissionKey: row.permission_key,
    scope: row.scope,
  }));

  const { allowed, excess } = grantsAreSubsetOf(roleGrants, actor.grants);
  if (allowed) return;

  throw new AppError(
    'FORBIDDEN',
    'Anda tidak boleh menetapkan role yang melebihi hak Anda',
    correlationId,
    {
      reason: 'ASSIGNMENT_EXCEEDS_ACTOR',
      excess: excess.map((grant) => `${grant.permissionKey}@${grant.scope}`),
    },
  );
}

/**
 * Batas 5 — role sistem/template hanya bisa diubah OWNER.
 *
 * Role template adalah bagian kontrak (10 template role tenant). Mengubahnya
 * mengubah arti role untuk seluruh tenant, jadi bukan operasi administratif
 * biasa.
 */
export function assertSystemRoleMutable(
  actor: ActorGrants,
  role: { readonly isSystem: boolean; readonly isTemplate: boolean },
  correlationId: string,
): void {
  if (!role.isSystem && !role.isTemplate) return;
  if (actor.isOwner) return;
  throw forbidden(correlationId, 'Role sistem/template hanya bisa diubah oleh Owner');
}

/**
 * Batas 3 (sisi platform) — OWNER tenant tidak boleh membuat role platform.
 *
 * Ditegakkan juga oleh schema: `role_assignments.role_id` ber-FK ke `roles`,
 * dan `platform_roles` adalah tabel lain tanpa FK dari `role_assignments`.
 * Fungsi ini menolak lebih awal dengan pesan yang jelas, bukan menggantikan
 * jaminan schema.
 */
export function assertNotPlatformRoleInTenant(
  platformRoleKey: string | null,
  correlationId: string,
): void {
  if (platformRoleKey === null) return;
  throw forbidden(correlationId, 'Role platform tidak bisa diberikan dalam konteks tenant');
}

/**
 * Batas 4 — tidak ada kaskade surut.
 *
 * Fungsi ini TIDAK melakukan apa pun, dan itu disengaja: ia ada supaya
 * ketiadaannya bisa diuji. Pencabutan permission pembuat tidak boleh menyentuh
 * `role_permissions` role yang sudah dibuatnya. Bila kelak ada yang menambahkan
 * kaskade, uji P-11 akan gagal.
 *
 * Mitigasi yang diterima ADR-0032: setiap perubahan `role_permissions` masuk
 * `audit_logs` dengan `actor_id`, sehingga role yang "lebih kuat dari
 * pembuatnya saat ini" bisa ditemukan lewat query audit.
 */
export function onActorPermissionRevoked(): void {
  // Sengaja kosong. Lihat komentar di atas.
}

/**
 * Gudang yang dicakup assignment `BRANCH`/`WAREHOUSE` aktif aktor untuk satu
 * permission di company konteks (kontrak R1a `04` §6 butir 1, P-05). Milik modul
 * Identity/RBAC; dipakai modul inventory tanpa meng-query tabel role langsung
 * (architecture 7.4).
 *
 * Assignment selalu ber-`company_id` (check `role_assignments_company_required_ck`),
 * sehingga hanya company konteks yang terbaca. Scope efektif = yang lebih sempit
 * dari scope grant dan scope assignment (matriks R0 `05` §1, #102): assignment
 * `BRANCH` butuh grant ≥ `BRANCH`; grant `OWN_RECORD` tidak memberi akses gudang. Hasil `undefined` = aktor tidak punya assignment seperti itu.
 * Assignment TENANT/COMPANY TIDAK dibaca di sini: grant-nya sudah dirakit
 * `loadActorGrants` ke konteks permintaan.
 */
export async function loadActorWarehouseScopes(
  tx: PoolClient,
  input: { tenantId: string; companyId: string; userId: string; permissionKey: string },
): Promise<ReadonlySet<string> | undefined> {
  const { rows } = await tx.query<{ assignments: number; warehouse_ids: string[] | null }>(
    `WITH a AS (
       SELECT ra.scope_type, ra.branch_id, ra.warehouse_id
         FROM role_assignments ra
         JOIN role_permissions rp
           ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
        WHERE ra.tenant_id = $1
          AND ra.company_id = $2
          AND ra.user_id = $3
          AND ra.revoked_at IS NULL
          AND rp.permission_key = $4
          -- Scope efektif = yang lebih sempit (matriks R0 05 §1, #102): grant
          -- @WAREHOUSE lewat assignment BRANCH tidak menunjuk gudang → tanpa akses.
          AND (
            (ra.scope_type = 'BRANCH' AND rp.scope IN ('TENANT', 'COMPANY', 'BRANCH'))
            OR (ra.scope_type = 'WAREHOUSE' AND rp.scope IN ('TENANT', 'COMPANY', 'BRANCH', 'WAREHOUSE'))
          )
     )
     SELECT (SELECT count(*)::int FROM a) AS assignments,
            (SELECT array_agg(DISTINCT w.id::text)
               FROM warehouses w
               JOIN a ON (a.scope_type = 'BRANCH' AND w.branch_id = a.branch_id)
                      OR (a.scope_type = 'WAREHOUSE' AND w.id = a.warehouse_id)
              WHERE w.company_id = $2) AS warehouse_ids`,
    [input.tenantId, input.companyId, input.userId, input.permissionKey],
  );
  const row = rows[0];
  if (row === undefined || row.assignments === 0) return undefined;
  return new Set(row.warehouse_ids ?? []);
}

/**
 * Jumlah user aktif (users ACTIVE + membership tenant dan company ACTIVE) yang memegang
 * `permission` dengan scope efektif ≥ COMPANY untuk company ini: assignment TENANT, atau
 * COMPANY di company ini. Dipakai aturan satu approver (3.1.2.4, `SELF_APPROVED`).
 * Milik modul Identity/RBAC (architecture 7.4).
 *
 * Policy RLS `role_assignments` menyembunyikan assignment TENANT (company_id NULL) saat
 * `app.company_id` terisi (review #115 B1). Query ini membaca di konteks TENANT saja —
 * `app.company_id` dikosongkan sementara di transaksi yang sama lalu dikembalikan; filter
 * tenant tetap berlaku dan hasilnya hanya sebuah angka.
 *
 * `excludeUserIds`: hitung pemegang selain orang-orang ini (aturan dua orang refund, `12` §4.1).
 */
export async function countActivePermissionHolders(
  tx: PoolClient,
  tenantId: string,
  companyId: string,
  permission: string,
  excludeUserIds: readonly string[] = [],
): Promise<number> {
  const { rows: saved } = await tx.query<{ v: string | null }>(
    `SELECT current_setting('app.company_id', true) AS v`,
  );
  await tx.query(`SELECT set_config('app.company_id', '', true)`);
  // Konteks dipulihkan sesudah query berhasil. Bila query gagal, transaksi ter-abort dan
  // di-rollback seluruhnya (set_config lokal ikut batal), jadi error asli dilempar apa adanya.
  {
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(DISTINCT ra.user_id)::int AS n
         FROM role_assignments ra
         JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
         JOIN users u ON u.id = ra.user_id AND u.status = 'ACTIVE'
         JOIN tenant_memberships tm
           ON tm.tenant_id = ra.tenant_id AND tm.user_id = ra.user_id AND tm.status = 'ACTIVE'
         JOIN company_memberships cm
           ON cm.tenant_id = ra.tenant_id AND cm.company_id = $2 AND cm.user_id = ra.user_id
          AND cm.status = 'ACTIVE'
        WHERE ra.tenant_id = $1 AND ra.revoked_at IS NULL
          AND rp.permission_key = $3 AND rp.scope IN ('TENANT', 'COMPANY')
          AND (ra.scope_type = 'TENANT' OR (ra.scope_type = 'COMPANY' AND ra.company_id = $2))
          AND ra.user_id <> ALL($4::uuid[])`,
      [tenantId, companyId, permission, [...excludeUserIds]],
    );
    await tx.query(`SELECT set_config('app.company_id', $1, true)`, [saved[0]?.v ?? '']);
    return rows[0]?.n ?? 0;
  }
}

/**
 * Jumlah user aktif di luar `excludeUserIds` yang memegang `permission` atas gudang tertentu
 * (scope efektif mencakup gudang itu: assignment TENANT/COMPANY dengan grant ≥ COMPANY,
 * BRANCH cabang gudang, atau WAREHOUSE gudang itu). Dasar pengecualian satu approver
 * dokumen gudang (3.1.2.4, `SELF_APPROVED`): self hanya bila hasilnya 0 (review #121 P3).
 * `excludeUserIds` = seluruh pembuat dokumen (adjustment: aktor; opname: pengaju dan semua
 * penghitung, DEC-R1A-11).
 * Konteks company dikosongkan sementara seperti `countActivePermissionHolders`.
 */
export async function countOtherWarehouseHolders(
  tx: PoolClient,
  input: {
    tenantId: string;
    companyId: string;
    excludeUserIds: readonly string[];
    permission: string;
    warehouseId: string;
  },
): Promise<number> {
  const { rows: saved } = await tx.query<{ v: string | null }>(
    `SELECT current_setting('app.company_id', true) AS v`,
  );
  await tx.query(`SELECT set_config('app.company_id', '', true)`);
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(DISTINCT ra.user_id)::int AS n
       FROM role_assignments ra
       JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
       JOIN users u ON u.id = ra.user_id AND u.status = 'ACTIVE'
       JOIN tenant_memberships tm
         ON tm.tenant_id = ra.tenant_id AND tm.user_id = ra.user_id AND tm.status = 'ACTIVE'
       JOIN company_memberships cm
         ON cm.tenant_id = ra.tenant_id AND cm.company_id = $2 AND cm.user_id = ra.user_id
        AND cm.status = 'ACTIVE'
       JOIN warehouses w ON w.tenant_id = ra.tenant_id AND w.company_id = $2 AND w.id = $5
      WHERE ra.tenant_id = $1 AND ra.revoked_at IS NULL AND ra.user_id <> ALL ($3::uuid[])
        AND rp.permission_key = $4
        AND (
          ((ra.scope_type = 'TENANT' OR (ra.scope_type = 'COMPANY' AND ra.company_id = $2))
             AND rp.scope IN ('TENANT', 'COMPANY'))
          OR (ra.scope_type = 'BRANCH' AND ra.company_id = $2 AND ra.branch_id = w.branch_id
             AND rp.scope IN ('TENANT', 'COMPANY', 'BRANCH'))
          OR (ra.scope_type = 'WAREHOUSE' AND ra.company_id = $2 AND ra.warehouse_id = w.id
             AND rp.scope IN ('TENANT', 'COMPANY', 'BRANCH', 'WAREHOUSE'))
        )`,
    [
      input.tenantId,
      input.companyId,
      [...input.excludeUserIds],
      input.permission,
      input.warehouseId,
    ],
  );
  await tx.query(`SELECT set_config('app.company_id', $1, true)`, [saved[0]?.v ?? '']);
  return rows[0]?.n ?? 0;
}

/**
 * Pengguna aktif pemegang `permission` (scope efektif ≥ COMPANY) untuk company ini, dengan
 * alamat email — penerima notifikasi operasional (kontrak R1a `10` §7.1, FR-127). Konteks
 * company dikosongkan sementara seperti `countActivePermissionHolders`.
 */
export async function listActivePermissionHolders(
  tx: PoolClient,
  tenantId: string,
  companyId: string,
  permission: string,
): Promise<{ userId: string; email: string }[]> {
  const { rows: saved } = await tx.query<{ v: string | null }>(
    `SELECT current_setting('app.company_id', true) AS v`,
  );
  await tx.query(`SELECT set_config('app.company_id', '', true)`);
  // Bila query gagal, transaksi ter-abort dan di-rollback seluruhnya (set_config lokal ikut
  // batal), sama dengan `countActivePermissionHolders`.
  const { rows } = await tx.query<{ user_id: string; email: string }>(
    `SELECT DISTINCT u.id AS user_id, u.email_normalized AS email
       FROM role_assignments ra
       JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
       JOIN users u ON u.id = ra.user_id AND u.status = 'ACTIVE'
       JOIN tenant_memberships tm
         ON tm.tenant_id = ra.tenant_id AND tm.user_id = ra.user_id AND tm.status = 'ACTIVE'
       JOIN company_memberships cm
         ON cm.tenant_id = ra.tenant_id AND cm.company_id = $2 AND cm.user_id = ra.user_id
        AND cm.status = 'ACTIVE'
      WHERE ra.tenant_id = $1 AND ra.revoked_at IS NULL
        AND rp.permission_key = $3 AND rp.scope IN ('TENANT', 'COMPANY')
        AND (ra.scope_type = 'TENANT' OR (ra.scope_type = 'COMPANY' AND ra.company_id = $2))
      ORDER BY u.id`,
    [tenantId, companyId, permission],
  );
  await tx.query(`SELECT set_config('app.company_id', $1, true)`, [saved[0]?.v ?? '']);
  return rows.map((r) => ({ userId: r.user_id, email: r.email }));
}

/** Alamat email pengguna aktif (notifikasi, kontrak R1a `10` §7.1); `null` bila tidak aktif. */
export async function getActiveUserEmail(tx: PoolClient, userId: string): Promise<string | null> {
  const { rows } = await tx.query<{ email: string }>(
    `SELECT email_normalized AS email FROM users WHERE id = $1 AND status = 'ACTIVE'`,
    [userId],
  );
  return rows[0]?.email ?? null;
}

/** Nama tampilan pengguna untuk jejak dokumen; id tidak dikenal tidak dikembalikan. */
export async function userNames(tx: PoolClient, ids: readonly (string | null)[]) {
  const { rows } = await tx.query<{ id: string; display_name: string }>(
    `SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])`,
    [[...new Set(ids.filter((x) => x !== null))]],
  );
  return new Map(rows.map((r) => [r.id, r.display_name]));
}
