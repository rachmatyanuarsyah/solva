/**
 * Akun customer: aktivasi, atur ulang, masuk, keluar, ganti password — kontrak R1a `18`
 * §3, §4 (FR-025, FR-030; DEC-R1A-142–145).
 *
 * Argon2 selalu di luar transaksi; transaksi yang membuat sesi atau mengganti password
 * mengunci baris kredensial dan memastikan hash-nya masih yang diverifikasi. Password dan
 * token tidak pernah masuk log, audit, outbox, atau pesan galat.
 */
import type { PoolClient } from 'pg';
import { AppError, unauthorized, uuidv7 } from '@solva/shared';
import { writeAudit } from '../audit/audit.js';
import type { AuditAction } from '../audit/audit.js';
import {
  createCustomerSession,
  findCustomerSession,
  revokeCustomerSessions,
} from '../auth/customer-session.js';
import type { CustomerSession } from '../auth/customer-session.js';
import type { RateLimiter, RateLimitedOperation } from '../auth/rate-limit.js';
import { normalizePhone } from '../order/checkout.js';
import { appendEvent } from '../outbox/outbox.js';
import {
  getStorefrontInfo,
  withStorefrontContext,
  withStorefrontWriteContext,
} from '../storefront/sites.js';
import type { StorefrontCall } from '../storefront/storefront.js';
import {
  consumeAccessRequests,
  customerEmailOf,
  findAccessRequest,
  lockCustomerEmail,
} from './access.js';
import { mergeGuestCart } from './carts.js';
import { hashCustomerPassword, passwordProblem, verifyCustomerPassword } from './password.js';

export interface CustomerAuthCall extends StorefrontCall {
  readonly limiter: RateLimiter;
  readonly clientIp: string;
  /** Hash IP/user agent untuk audit (`16` §2.1). */
  readonly client?: { readonly ipHash: string; readonly userAgentHash: string | null };
}

export interface CustomerProfile {
  readonly email: string;
  readonly fullName: string;
  readonly phone: string | null;
}

function invalid(call: StorefrontCall, field: string, message: string): AppError {
  return new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', call.correlationId, {
    fieldErrors: { [field]: [message] },
  });
}

function linkGone(call: StorefrontCall): AppError {
  return new AppError('NOT_FOUND', 'Tautan tidak berlaku', call.correlationId);
}

function profileName(call: StorefrontCall, raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (name.length < 1 || name.length > 120 || name.includes('\0')) {
    throw invalid(call, 'fullName', 'Teks 1–120 karakter');
  }
  return name;
}

function profilePhone(call: StorefrontCall, raw: unknown): string {
  const phone = typeof raw === 'string' ? normalizePhone(raw) : null;
  if (phone === null) throw invalid(call, 'phone', 'Nomor telepon Indonesia, mis. 0812…');
  return phone;
}

/** Hitung satu percobaan; `false` = batas sudah penuh (tidak menambah hitungan). */
function reserve(call: CustomerAuthCall, op: RateLimitedOperation, identity: string): boolean {
  return call.limiter.check(op, identity).allowed;
}

async function setAuditClient(tx: PoolClient, call: CustomerAuthCall): Promise<void> {
  if (call.client === undefined) return;
  await tx.query(
    `SELECT set_config('app.ip_hash', $1, true), set_config('app.user_agent_hash', $2, true)`,
    [call.client.ipHash, call.client.userAgentHash ?? ''],
  );
}

function auditCustomer(
  tx: PoolClient,
  call: StorefrontCall,
  accountId: string,
  action: AuditAction,
): Promise<void> {
  return writeAudit(tx, {
    tenantId: call.site.tenantId,
    companyId: call.site.companyId,
    actorType: 'CUSTOMER',
    actorId: accountId,
    action,
    resourceType: 'customer_account',
    resourceId: accountId,
    after: { status: 'REGISTERED' },
    correlationId: call.correlationId,
  });
}

function passwordChangedEvent(tx: PoolClient, call: StorefrontCall, accountId: string) {
  return appendEvent(tx, {
    eventId: uuidv7(),
    eventName: 'customer.password_changed',
    occurredAt: new Date(),
    tenantId: call.site.tenantId,
    companyId: call.site.companyId,
    aggregateType: 'customer_account',
    aggregateId: accountId,
    correlationId: call.correlationId,
    actor: { type: 'SYSTEM', id: null },
    payload: { customerAccountId: accountId, storefrontId: call.site.storefrontId },
  });
}

interface AccountRow {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  kind: 'GUEST' | 'REGISTERED';
}

async function findAccountByEmail(
  tx: PoolClient,
  email: string,
  lock: boolean,
): Promise<AccountRow | null> {
  const { rows } = await tx.query<AccountRow>(
    `SELECT id, email, full_name, phone, kind FROM customer_accounts
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        -- NO KEY: FOR UPDATE bertabrakan dengan kunci FK dari INSERT sesi (login bersamaan),
        -- sehingga atur ulang password dapat deadlock dengan login.
        AND email_normalized = $1 ${lock ? 'FOR NO KEY UPDATE' : ''}`,
    [email],
  );
  return rows[0] ?? null;
}

export interface AccessInfo {
  readonly requestId: string;
  readonly email: string;
  readonly purpose: 'ACTIVATE' | 'RESET';
}

/** Isi form `/akun/password`; membaca tidak menghabiskan tautan (`18` §3.2). */
export function getAccessInfo(
  call: StorefrontCall,
  input: { token: unknown },
): Promise<AccessInfo> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const request = await findAccessRequest(tx, {
      token: input.token,
      storefrontId: call.site.storefrontId,
    });
    if (request === null) throw linkGone(call);
    const account = await findAccountByEmail(tx, request.email, false);
    return {
      requestId: request.id,
      email: request.email,
      purpose: account?.kind === 'REGISTERED' ? 'RESET' : 'ACTIVATE',
    };
  });
}

export interface SetPasswordInput {
  readonly token?: unknown;
  readonly requestId?: unknown;
  readonly password?: unknown;
  readonly fullName?: unknown;
  readonly phone?: unknown;
  /** Cart tamu yang digabung ke cart akun saat sesi dibuat (§5). */
  readonly cartToken?: unknown;
}

export interface SetPasswordResult {
  readonly sessionToken: string;
  /** `true` = aktivasi (untuk `sign_up`, PR 3); `false` = atur ulang. */
  readonly activated: boolean;
  /** Baris cart tamu yang tidak dipindahkan karena melewati batas 50 (§5). */
  readonly cartDropped: number;
}

export async function setCustomerPassword(
  call: CustomerAuthCall,
  input: SetPasswordInput,
): Promise<SetPasswordResult> {
  // 1. Token diperiksa sebelum Argon2 (`18` §3.3).
  const before = await withStorefrontContext(
    call.pool,
    call.site,
    call.correlationId,
    async (tx) => {
      const request = await findAccessRequest(tx, {
        token: input.token,
        storefrontId: call.site.storefrontId,
      });
      if (request === null) throw linkGone(call);
      if (input.requestId !== request.id) {
        throw new AppError('CONFLICT', 'Halaman sudah usang; muat ulang', call.correlationId);
      }
      const account = await findAccountByEmail(tx, request.email, false);
      const info = await getStorefrontInfo(tx, call.site);
      return { request, account, storefrontName: info.name };
    },
  );
  const problem = passwordProblem(input.password, {
    email: before.request.email,
    storefrontName: before.storefrontName,
  });
  if (problem !== null) throw invalid(call, 'password', problem);

  // Nama dan telepon hanya dipakai aktivasi; atur ulang tidak mengubah profil.
  let fullName = '';
  let phone: string | null = null;
  if (before.account?.kind !== 'REGISTERED') {
    fullName = profileName(call, input.fullName);
    phone = profilePhone(call, input.phone);
  }
  const passwordHash = await hashCustomerPassword(call.correlationId, input.password as string);

  // 2. Tulis: tujuan ditentukan ulang di bawah kunci email (`18` §3.1).
  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    await setAuditClient(tx, call);
    const email = before.request.email;
    await lockCustomerEmail(tx, email);
    const request = await findAccessRequest(tx, {
      token: input.token,
      storefrontId: call.site.storefrontId,
      lock: true,
    });
    if (request === null) throw linkGone(call);
    let account = await findAccountByEmail(tx, email, true);
    const activated = account?.kind !== 'REGISTERED';

    if (!activated) {
      const accountId = (account as AccountRow).id;
      await tx.query(
        `UPDATE customer_credentials SET password_hash = $2, password_changed_at = now(),
                updated_at = now() WHERE customer_account_id = $1`,
        [accountId, passwordHash],
      );
      await revokeCustomerSessions(tx, {
        customerAccountId: accountId,
        reason: 'PASSWORD_RESET',
      });
    } else {
      if (account === null) {
        await tx.query(
          `INSERT INTO customer_accounts (id, tenant_id, company_id, email_normalized, email,
              full_name, phone, kind)
           VALUES ($1, $2, $3, $4, $4, $5, $6, 'GUEST')
           ON CONFLICT (tenant_id, company_id, email_normalized) DO NOTHING`,
          [uuidv7(), call.site.tenantId, call.site.companyId, email, fullName, phone],
        );
        account = (await findAccountByEmail(tx, email, true)) as AccountRow;
      }
      await tx.query(
        `UPDATE customer_accounts SET kind = 'REGISTERED', activated_at = now(), full_name = $2,
                phone = $3, updated_at = now() WHERE id = $1`,
        [account.id, fullName, phone],
      );
      await tx.query(
        `INSERT INTO customer_credentials (id, tenant_id, company_id, customer_account_id,
            password_hash)
         VALUES ($1, $2, $3, $4, $5)`,
        [uuidv7(), call.site.tenantId, call.site.companyId, account.id, passwordHash],
      );
    }
    const accountId = (account as AccountRow).id;
    await consumeAccessRequests(tx, email);
    // Akun sudah terkunci (`findAccountByEmail`) atau baru dibuat di transaksi ini.
    const cartDropped = await mergeGuestCart(tx, {
      storefrontId: call.site.storefrontId,
      accountId,
      token: input.cartToken,
    });
    const session = await createCustomerSession(tx, {
      customerAccountId: accountId,
      storefrontId: call.site.storefrontId,
    });
    await auditCustomer(
      tx,
      call,
      accountId,
      activated ? 'customer.account.activated' : 'customer.password.reset',
    );
    if (!activated) await passwordChangedEvent(tx, call, accountId);
    return { sessionToken: session.token, activated, cartDropped };
  });
}

export interface LoginCustomerInput {
  readonly email?: unknown;
  readonly password?: unknown;
  readonly cartToken?: unknown;
}

export interface LoginCustomerOptions {
  /**
   * Verifikasi captcha bila batas per email tercapai. `undefined` = captcha tidak
   * terpasang: batas itu menolak (`18` §4.1).
   */
  readonly verifyCaptcha?: () => Promise<void>;
}

export async function loginCustomer(
  call: CustomerAuthCall,
  input: LoginCustomerInput,
  options: LoginCustomerOptions = {},
): Promise<{ sessionToken: string; cartDropped: number }> {
  const email = customerEmailOf(input.email);
  const password = typeof input.password === 'string' ? input.password : '';
  if (email === null || password === '' || password.length > 1024) {
    throw unauthorized(call.correlationId);
  }
  // Identitas memuat tenant dan company: serangan di satu toko tidak menyentuh tenant lain.
  const emailKey = `${call.site.tenantId}:${call.site.companyId}:${email}`;
  const pairKey = `${emailKey}:${call.clientIp}`;
  const limited = (): never => {
    throw new AppError('RATE_LIMITED', 'Terlalu banyak percobaan', call.correlationId, {
      retryAfterSeconds: 300,
    });
  };
  // Pasangan email+alamat diperiksa lebih dulu; ditolak di sini tidak menambah hitungan email.
  if (!reserve(call, 'storefront.account.login.email_ip', pairKey)) limited();
  const emailCounted = reserve(call, 'storefront.account.login.email', emailKey);
  if (!emailCounted) {
    if (options.verifyCaptcha === undefined) limited();
    else await options.verifyCaptcha();
  }

  const found = await withStorefrontContext(
    call.pool,
    call.site,
    call.correlationId,
    async (tx) => {
      const { rows } = await tx.query<{ id: string; password_hash: string }>(
        `SELECT a.id, c.password_hash FROM customer_accounts a
           JOIN customer_credentials c ON c.customer_account_id = a.id
          WHERE a.company_id = nullif(current_setting('app.company_id', true), '')::uuid
            AND a.email_normalized = $1 AND a.kind = 'REGISTERED'`,
        [email],
      );
      return rows[0] ?? null;
    },
  );
  const ok = await verifyCustomerPassword(
    call.correlationId,
    found?.password_hash ?? null,
    password,
  );
  if (!ok || found === null) {
    process.stderr.write(`[${call.correlationId}] customer.login: gagal\n`);
    throw unauthorized(call.correlationId);
  }
  // Hanya kegagalan yang dihitung.
  call.limiter.refund('storefront.account.login.email_ip', pairKey);
  if (emailCounted) call.limiter.refund('storefront.account.login.email', emailKey);

  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    // Akun dikunci sebelum kredensial, urutan yang sama dengan atur ulang (tanpa deadlock).
    await tx.query(`SELECT 1 FROM customer_accounts WHERE id = $1 FOR NO KEY UPDATE`, [found.id]);
    await assertHashUnchanged(tx, call, found.id, found.password_hash);
    const cartDropped = await mergeGuestCart(tx, {
      storefrontId: call.site.storefrontId,
      accountId: found.id,
      token: input.cartToken,
    });
    const session = await createCustomerSession(tx, {
      customerAccountId: found.id,
      storefrontId: call.site.storefrontId,
    });
    return { sessionToken: session.token, cartDropped };
  });
}

/** Sesi yang berakhir bukan masuk yang gagal: pesannya berbeda (DEC-R1A-157). */
const sessionEnded = (correlationId: string): AppError =>
  unauthorized(correlationId, 'Silakan masuk kembali');

/** Kunci kredensial; password yang sudah diganti membatalkan verifikasi lama (`18` §3.3). */
async function assertHashUnchanged(
  tx: PoolClient,
  call: StorefrontCall,
  accountId: string,
  verified: string,
  denied: (correlationId: string) => AppError = unauthorized,
): Promise<void> {
  const { rows } = await tx.query<{ password_hash: string }>(
    `SELECT password_hash FROM customer_credentials WHERE customer_account_id = $1 FOR UPDATE`,
    [accountId],
  );
  if (rows[0]?.password_hash !== verified) throw denied(call.correlationId);
}

/** Sesi sah atau `UNAUTHORIZED`; tidak pernah turun menjadi tamu (`18` §4). */
export function resolveCustomerSession(
  call: StorefrontCall,
  token: string,
): Promise<CustomerSession> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const session = await findCustomerSession(tx, {
      token,
      storefrontId: call.site.storefrontId,
    });
    if (session === null) throw sessionEnded(call.correlationId);
    return session;
  });
}

export function getCustomerProfile(
  call: StorefrontCall,
  session: CustomerSession,
): Promise<CustomerProfile> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<AccountRow>(
      `SELECT id, email, full_name, phone, kind FROM customer_accounts WHERE id = $1`,
      [session.customerAccountId],
    );
    const row = rows[0];
    if (row === undefined) throw sessionEnded(call.correlationId);
    return { email: row.email, fullName: row.full_name, phone: row.phone };
  });
}

/** Nama dan telepon; keduanya wajib, sama dengan aktivasi (DEC-R1A-156). */
export function updateCustomerProfile(
  call: StorefrontCall,
  session: CustomerSession,
  input: { fullName?: unknown; phone?: unknown },
): Promise<CustomerProfile> {
  const fullName = profileName(call, input.fullName);
  const phone = profilePhone(call, input.phone);
  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<AccountRow>(
      `UPDATE customer_accounts SET full_name = $2, phone = $3, updated_at = now()
        WHERE id = $1 RETURNING id, email, full_name, phone, kind`,
      [session.customerAccountId, fullName, phone],
    );
    const row = rows[0];
    if (row === undefined) throw sessionEnded(call.correlationId);
    return { email: row.email, fullName: row.full_name, phone: row.phone };
  });
}

export function logoutCustomer(
  call: StorefrontCall,
  session: CustomerSession,
): Promise<{ loggedOut: true }> {
  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    await revokeCustomerSessions(tx, {
      customerAccountId: session.customerAccountId,
      reason: 'LOGOUT',
      onlyId: session.id,
    });
    return { loggedOut: true as const };
  });
}

export async function changeCustomerPassword(
  call: CustomerAuthCall,
  session: CustomerSession,
  input: { oldPassword?: unknown; newPassword?: unknown },
): Promise<{ changed: true }> {
  const limitKey = session.customerAccountId;
  if (!reserve(call, 'storefront.account.password.account', limitKey)) {
    throw new AppError('RATE_LIMITED', 'Terlalu banyak percobaan', call.correlationId, {
      retryAfterSeconds: 900,
    });
  }
  const current = await withStorefrontContext(
    call.pool,
    call.site,
    call.correlationId,
    async (tx) => {
      const { rows } = await tx.query<{ email_normalized: string; password_hash: string }>(
        `SELECT a.email_normalized, c.password_hash FROM customer_accounts a
           JOIN customer_credentials c ON c.customer_account_id = a.id
          WHERE a.id = $1`,
        [session.customerAccountId],
      );
      const info = await getStorefrontInfo(tx, call.site);
      return { row: rows[0], storefrontName: info.name };
    },
  );
  const row = current.row;
  if (row === undefined) throw sessionEnded(call.correlationId);
  const oldPassword = typeof input.oldPassword === 'string' ? input.oldPassword : '';
  const ok =
    oldPassword.length <= 1024 &&
    (await verifyCustomerPassword(call.correlationId, row.password_hash, oldPassword));
  if (!ok) throw invalid(call, 'oldPassword', 'Password lama salah');
  call.limiter.refund('storefront.account.password.account', limitKey);
  const problem = passwordProblem(input.newPassword, {
    email: row.email_normalized,
    storefrontName: current.storefrontName,
  });
  if (problem !== null) throw invalid(call, 'newPassword', problem);
  const passwordHash = await hashCustomerPassword(call.correlationId, input.newPassword as string);

  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    await setAuditClient(tx, call);
    // Urutan kunci sama dengan `setCustomerPassword`: email, lalu kredensial, lalu sesi.
    await lockCustomerEmail(tx, row.email_normalized);
    await assertHashUnchanged(tx, call, session.customerAccountId, row.password_hash, sessionEnded);
    // Sesi dapat dicabut (atur ulang, keluar) selagi Argon2 berjalan.
    const still = await tx.query(`SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL`, [
      session.id,
    ]);
    if ((still.rowCount ?? 0) === 0) throw sessionEnded(call.correlationId);
    await tx.query(
      `UPDATE customer_credentials SET password_hash = $2, password_changed_at = now(),
              updated_at = now() WHERE customer_account_id = $1`,
      [session.customerAccountId, passwordHash],
    );
    await revokeCustomerSessions(tx, {
      customerAccountId: session.customerAccountId,
      reason: 'PASSWORD_CHANGED',
      exceptId: session.id,
    });
    // Mengganti password mematikan tautan yang belum dipakai (`18` §3.2).
    await consumeAccessRequests(tx, row.email_normalized);
    await auditCustomer(tx, call, session.customerAccountId, 'customer.password.changed');
    await passwordChangedEvent(tx, call, session.customerAccountId);
    return { changed: true as const };
  });
}
