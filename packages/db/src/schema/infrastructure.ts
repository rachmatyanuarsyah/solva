/**
 * Infrastruktur — outbox, inbox, idempotency, audit, job runs.
 *
 * `audit_logs` dan `outbox_events` append-only (trigger di migration 0001).
 * `inbox_processed_events` tidak ber-FK ke `outbox_events`: consumer boleh
 * menerima event dari instance lain / replay, jadi FK akan memaksa urutan
 * insert yang tidak dijamin pada delivery at-least-once.
 */
import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { createdAt, updatedAt } from './_columns.js';
import { tenants } from './platform.js';
import { companies } from './organization.js';

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey(), // = event_id pada envelope 7.7.1
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    eventType: text('event_type').notNull(),
    eventVersion: smallint('event_version').notNull().default(1),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb('payload').notNull(),
    headers: jsonb('headers')
      .notNull()
      .default(sql`'{}'::jsonb`),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    attemptCount: smallint('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    status: text('status').notNull().default('PENDING'),
    lastError: text('last_error'),
  },
  (t) => [
    foreignKey({
      name: 'outbox_events_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    index('outbox_events_relay_idx')
      .on(t.status, t.nextAttemptAt)
      .where(sql`${t.status} IN ('PENDING','FAILED')`),
    index('outbox_events_tenant_idx').on(t.tenantId, t.companyId, t.occurredAt),
    index('outbox_events_aggregate_idx').on(t.aggregateType, t.aggregateId),
    check('outbox_events_version_ck', sql`${t.eventVersion} >= 1`),
    check('outbox_events_attempt_ck', sql`${t.attemptCount} >= 0`),
    check(
      'outbox_events_status_ck',
      sql`${t.status} IN ('PENDING','PUBLISHED','FAILED','DEAD_LETTER')`,
    ),
  ],
);

/** Dedupe at-least-once. PK komposit = idempotensi consumer tanpa tabel tambahan. */
export const inboxProcessedEvents = pgTable(
  'inbox_processed_events',
  {
    consumer: text('consumer').notNull(),
    eventId: uuid('event_id').notNull(),
    tenantId: uuid('tenant_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'inbox_processed_events_pk', columns: [t.consumer, t.eventId] }),
    foreignKey({
      name: 'inbox_processed_events_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [tenants.id],
    }),
  ],
);

export const idempotencyRecords = pgTable(
  'idempotency_records',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    operation: text('operation').notNull(),
    idempotencyKey: uuid('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    status: text('status').notNull().default('IN_PROGRESS'),
    responseStatus: smallint('response_status'),
    responseBody: jsonb('response_body'),
    resourceType: text('resource_type'),
    resourceId: uuid('resource_id'),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'idempotency_records_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    unique('idempotency_records_uq').on(t.tenantId, t.operation, t.idempotencyKey),
    index('idempotency_records_expiry_idx').on(t.expiresAt),
    check(
      'idempotency_records_status_ck',
      sql`${t.status} IN ('IN_PROGRESS','COMPLETED','FAILED')`,
    ),
  ],
);

/** Append-only (trigger). Tanpa `updated_at`. */
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    companyId: uuid('company_id'),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: uuid('resource_id'),
    beforeSnapshot: jsonb('before_snapshot'),
    afterSnapshot: jsonb('after_snapshot'),
    flags: text('flags')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    ipHash: text('ip_hash'),
    userAgentHash: text('user_agent_hash'),
    correlationId: uuid('correlation_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'audit_logs_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    index('audit_logs_tenant_time_idx').on(t.tenantId, t.createdAt),
    check(
      'audit_logs_actor_type_ck',
      sql`${t.actorType} IN ('USER','SYSTEM','PLATFORM_OPERATOR','CUSTOMER')`,
    ),
  ],
);

export const jobRuns = pgTable(
  'job_runs',
  {
    id: uuid('id').primaryKey(),
    tenantId: uuid('tenant_id'),
    companyId: uuid('company_id'),
    jobName: text('job_name').notNull(),
    jobKey: text('job_key').notNull(),
    status: text('status').notNull().default('RUNNING'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    attempt: smallint('attempt').notNull().default(1),
    detail: jsonb('detail')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'job_runs_company_fk',
      columns: [t.tenantId, t.companyId],
      foreignColumns: [companies.tenantId, companies.id],
    }),
    foreignKey({
      name: 'job_runs_tenant_fk',
      columns: [t.tenantId],
      foreignColumns: [tenants.id],
    }),
    unique('job_runs_uq').on(t.tenantId, t.jobName, t.jobKey).nullsNotDistinct(),
    check('job_runs_status_ck', sql`${t.status} IN ('RUNNING','SUCCEEDED','FAILED','SKIPPED')`),
  ],
);
