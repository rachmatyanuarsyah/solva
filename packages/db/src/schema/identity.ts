/**
 * Identity — global (tanpa tenant_id).
 *
 * `users` sengaja platform-scoped: satu orang bisa menjadi anggota beberapa tenant.
 * RLS tenant tidak berlaku di sini; akses dijaga role database + procedure.
 */
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_columns.js';

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    emailNormalized: text('email_normalized').notNull(),
    displayName: text('display_name').notNull(),
    status: text('status').notNull().default('INVITED'),
    mfaEnrolledAt: timestamp('mfa_enrolled_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique('users_email_uq').on(t.emailNormalized),
    check('users_status_ck', sql`${t.status} IN ('INVITED','ACTIVE','DISABLED')`),
    check('users_email_lower_ck', sql`${t.emailNormalized} = lower(${t.emailNormalized})`),
  ],
);

export const userCredentials = pgTable(
  'user_credentials',
  {
    userId: uuid('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    passwordHash: text('password_hash').notNull(),
    passwordUpdatedAt: timestamp('password_updated_at', { withTimezone: true }).notNull(),
    failedAttemptCount: smallint('failed_attempt_count').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check('user_credentials_failed_ck', sql`${t.failedAttemptCount} >= 0`)],
);

/**
 * 10 recovery code per enrolment, di-hash. Append-only kecuali `used_at`.
 * Tidak ada `updated_at` — satu-satunya mutasi adalah penandaan pemakaian.
 */
export const mfaRecoveryCodes = pgTable(
  'mfa_recovery_codes',
  {
    id: uuid('id').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    batchId: uuid('batch_id').notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('mfa_recovery_codes_uq').on(t.userId, t.codeHash),
    index('mfa_recovery_codes_batch_idx').on(t.userId, t.batchId),
  ],
);
