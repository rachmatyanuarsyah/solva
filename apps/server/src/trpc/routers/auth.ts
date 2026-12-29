/**
 * `auth.*` dan `context.*` — kontrak R0 `03` §5.3.
 *
 * Belum di router ini (menyusul, layar SCR-003 menampilkan "belum tersedia"):
 * `auth.session.list/revoke`, `rbac.*`, `membership.*`.
 */
import { TRPCError } from '@trpc/server';
import {
  confirmMfaEnrollment,
  createSqlContextRepository,
  enforceRateLimit,
  enrollMfa,
  findMfaStatus,
  hashToken,
  loadActorGrants,
  login,
  logout,
  resolveContext,
  resolveSession,
  useRecoveryCode,
  verifyMfa,
  withResolvedContext,
} from '@solva/domain';
import { AppError, isUuid } from '@solva/shared';
import { SESSION_COOKIE, clearSessionCookie, readCookie, setSessionCookie } from '../context.js';
import { clientAddress } from '../client-ip.js';
import type { ServerContext } from '../context.js';
import {
  mfaPendingProcedure,
  objectInput,
  publicProcedure,
  router,
  tenantProcedure,
  toTrpcError,
} from '../trpc.js';

/** ADR-0045: satu bucket per alamat klien untuk login dan faktor kedua. */
function throttleByAddress(ctx: ServerContext): void {
  enforceRateLimit(
    ctx.deps.authDeps.rateLimiter,
    'auth.ip',
    clientAddress(ctx.req, ctx.deps.trustedProxies),
    ctx.correlationId,
  );
}

function requireString(value: unknown, field: string, correlationId: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw toTrpcError(
      new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', correlationId, {
        fieldErrors: { [field]: ['Wajib diisi'] },
      }),
    );
  }
  return value;
}

/** Kunci permission polos (tanpa `@SCOPE`), unik dan terurut — bentuk `ContextMe.permissions`. */
function plainPermissionKeys(grants: Iterable<string>): string[] {
  const keys = new Set<string>();
  for (const grant of grants) {
    const at = grant.lastIndexOf('@');
    keys.add(at < 0 ? grant : grant.slice(0, at));
  }
  return [...keys].sort();
}

export const authRouter = router({
  login: publicProcedure
    .input(objectInput<{ email?: unknown; password?: unknown; audience?: unknown }>())
    .mutation(async ({ ctx, input }) => {
      throttleByAddress(ctx);
      const email = requireString(input.email, 'email', ctx.correlationId);
      const password = requireString(input.password, 'password', ctx.correlationId);
      // Admin SPA hanya untuk staf. Login PLATFORM menyusul bersama platform console.
      if (input.audience !== undefined && input.audience !== 'STAFF') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'audience tidak didukung' });
      }
      const result = await login(ctx.deps.authDeps, {
        email,
        password,
        audience: 'STAFF',
        correlationId: ctx.correlationId,
      });
      if (result.mfaRequired) {
        return { mfaRequired: true as const, challengeToken: result.challengeToken as string };
      }
      setSessionCookie(ctx, result.sessionToken as string);
      return { mfaRequired: false as const };
    }),

  mfa: router({
    verify: publicProcedure
      .input(objectInput<{ challengeToken?: unknown; totpCode?: unknown }>())
      .mutation(async ({ ctx, input }) => {
        throttleByAddress(ctx);
        const result = await verifyMfa(ctx.deps.authDeps, {
          challengeToken: requireString(input.challengeToken, 'challengeToken', ctx.correlationId),
          totpCode: requireString(input.totpCode, 'totpCode', ctx.correlationId),
          correlationId: ctx.correlationId,
        });
        setSessionCookie(ctx, result.sessionToken);
        return { ok: true as const };
      }),

    useRecoveryCode: publicProcedure
      .input(objectInput<{ challengeToken?: unknown; recoveryCode?: unknown }>())
      .mutation(async ({ ctx, input }) => {
        throttleByAddress(ctx);
        const result = await useRecoveryCode(ctx.deps.authDeps, {
          challengeToken: requireString(input.challengeToken, 'challengeToken', ctx.correlationId),
          recoveryCode: requireString(input.recoveryCode, 'recoveryCode', ctx.correlationId),
          correlationId: ctx.correlationId,
        });
        setSessionCookie(ctx, result.sessionToken);
        return { remainingCodes: result.remainingCodes };
      }),

    /**
     * Enrolment TERTUNDA (ADR-0044): berlaku setelah `auth.mfa.confirm`. Bila
     * MFA sudah aktif, `currentTotpCode` wajib (step-up); bila belum,
     * `currentPassword` wajib (ADR-0045).
     */
    enroll: mfaPendingProcedure
      .input(objectInput<{ currentTotpCode?: unknown; currentPassword?: unknown }>())
      .mutation(async ({ ctx, input }) => {
        const userId = ctx.request.userId as string;
        const { rows } = await ctx.deps.appPool.query<{ email_normalized: string }>(
          `SELECT email_normalized FROM users WHERE id = $1`,
          [userId],
        );
        return enrollMfa(ctx.deps.authDeps, {
          userId,
          accountName: rows[0]?.email_normalized ?? userId,
          correlationId: ctx.correlationId,
          ...(typeof input.currentTotpCode === 'string'
            ? { currentTotpCode: input.currentTotpCode }
            : {}),
          ...(typeof input.currentPassword === 'string'
            ? { currentPassword: input.currentPassword }
            : {}),
        });
      }),

    /** Sesi tanpa MFA diganti sesi baru; cookie lama tidak berlaku lagi (ADR-0049 §4). */
    confirm: mfaPendingProcedure
      .input(objectInput<{ totpCode?: unknown }>())
      .mutation(async ({ ctx, input }) => {
        const totpCode = requireString(input.totpCode, 'totpCode', ctx.correlationId);
        const token = readCookie(ctx.req, SESSION_COOKIE) as string;
        const session = await resolveSession(ctx.deps.authDeps, token);
        if (session === null) {
          throw new AppError('UNAUTHORIZED', 'Sesi tidak sah', ctx.correlationId);
        }
        const result = await confirmMfaEnrollment(ctx.deps.authDeps, {
          session,
          totpCode,
          correlationId: ctx.correlationId,
        });
        if (result.sessionToken !== null) setSessionCookie(ctx, result.sessionToken);
        return { confirmed: true as const };
      }),
  }),

  /** Mencabut session saat ini (bukan menghapus baris) dan menghapus cookie. */
  logout: publicProcedure.mutation(async ({ ctx }) => {
    const token = readCookie(ctx.req, SESSION_COOKIE);
    try {
      if (token !== null && token !== '') {
        const session = await resolveSession(ctx.deps.authDeps, token);
        if (session !== null && session.tenantId !== null) {
          await logout(ctx.deps.authDeps, session.id, session.tenantId);
        }
      }
    } finally {
      // Cookie dihapus walau pencabutan gagal: browser tidak menyimpan token
      // yang mungkin masih sah lebih lama dari perlu.
      clearSessionCookie(ctx);
    }
    return { ok: true as const };
  }),
});

export const contextRouter = router({
  me: mfaPendingProcedure.query(async ({ ctx }) => {
    const request = ctx.request;
    const token = readCookie(ctx.req, SESSION_COOKIE) as string;
    const session = await resolveSession(ctx.deps.authDeps, token);
    return withResolvedContext(ctx.deps.appPool, request, async (tx) => {
      const user = await tx.query<{ id: string; email_normalized: string; display_name: string }>(
        `SELECT id, email_normalized, display_name FROM users WHERE id = $1`,
        [request.userId],
      );
      const tenant = await tx.query<{ id: string; slug: string; name: string; status: string }>(
        `SELECT id, slug, name, status FROM tenants WHERE id = $1`,
        [request.tenantId],
      );
      const companies = await tx.query<{
        id: string;
        legal_name: string;
        display_name: string;
        status: string;
        timezone: string;
      }>(
        `SELECT c.id, c.legal_name, c.display_name, c.status, c.timezone
           FROM company_memberships cm
           JOIN companies c ON c.tenant_id = cm.tenant_id AND c.id = cm.company_id
          WHERE cm.user_id = $1 AND cm.status = 'ACTIVE'
          ORDER BY c.display_name`,
        [request.userId],
      );
      const preferred = session?.companyId ?? null;
      const activeCompanyId =
        preferred !== null &&
        companies.rows.some((c) => c.id === preferred && c.status === 'ACTIVE')
          ? preferred
          : null;
      const grants = await loadActorGrants(
        tx,
        request.tenantId as string,
        request.userId as string,
        {
          companyId: activeCompanyId,
        },
      );
      const owners = await tx.query<{ n: number }>(
        `SELECT count(DISTINCT ra.user_id)::int AS n
           FROM role_assignments ra
           JOIN roles r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
           JOIN tenant_memberships tm ON tm.tenant_id = ra.tenant_id AND tm.user_id = ra.user_id
          WHERE ra.tenant_id = $1 AND r.key = 'OWNER' AND ra.revoked_at IS NULL
            AND tm.status = 'ACTIVE'`,
        [request.tenantId],
      );
      const mfa = await findMfaStatus(tx, request.tenantId as string, request.userId as string);
      const held = mfa.required && !request.mfaSatisfied;
      const u = user.rows[0];
      const tn = tenant.rows[0];
      if (u === undefined || tn === undefined) {
        throw new AppError('UNAUTHORIZED', 'Sesi tidak sah', ctx.correlationId);
      }
      return {
        user: { id: u.id, email: u.email_normalized, displayName: u.display_name },
        tenant: { id: tn.id, slug: tn.slug, name: tn.name, status: tn.status },
        companies: companies.rows.map((c) => ({
          id: c.id,
          legalName: c.legal_name,
          displayName: c.display_name,
          status: c.status,
          timezone: c.timezone,
        })),
        activeCompanyId,
        permissions: held
          ? []
          : plainPermissionKeys(grants.grants.map((g) => `${g.permissionKey}@${g.scope}`)),
        mfaSatisfied: request.mfaSatisfied,
        mfaRequired: mfa.required,
        mfaEnrolled: mfa.enrolled,
        singleOwnerWarning: (owners.rows[0]?.n ?? 0) === 1,
      };
    });
  }),

  /**
   * Kriteria [K] isolasi company (kontrak §5.3): company diverifikasi lewat
   * langkah 5 dan 6 `resolveContext`; pesan sama untuk "tidak ada" dan "bukan
   * anggota". Pilihan disimpan di baris session sebagai preferensi.
   */
  switchCompany: tenantProcedure
    .input(objectInput<{ companyId?: unknown }>(true))
    .mutation(async ({ ctx, input }) => {
      const companyId = input.companyId;
      if (typeof companyId !== 'string' || !isUuid(companyId)) {
        throw toTrpcError(
          new AppError('FORBIDDEN', 'Tidak memiliki akses ke company ini', ctx.correlationId),
        );
      }
      const token = readCookie(ctx.req, SESSION_COOKIE) as string;
      const client = await ctx.deps.appPool.connect();
      try {
        await client.query('BEGIN');
        const verified = await resolveContext(client, createSqlContextRepository(), {
          sessionToken: token,
          builder: 'company',
          requestedCompanyId: companyId,
          correlationId: ctx.correlationId,
        });
        const updated = await client.query(
          `UPDATE sessions SET company_id = $2, updated_at = now() WHERE token_hash = $1`,
          [hashToken(token), companyId],
        );
        if (updated.rowCount !== 1) {
          throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', ctx.correlationId);
        }
        await client.query('COMMIT');
        return { companyId, permissions: plainPermissionKeys(verified.permissions) };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    }),
});
