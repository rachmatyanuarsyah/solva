-- ============================================================================
-- Uji negatif R0-06 — dijalankan pada PostgreSQL 15.20, data sintetis.
-- Seed sebagai superuser (bypass RLS), uji sebagai app_rw (non-superuser, FORCE RLS).
-- ============================================================================
\set ON_ERROR_STOP off
\pset pager off

-- ---------- SEED (superuser) ----------
INSERT INTO plans (id, code, name) VALUES
  ('01900000-0000-7000-8000-000000000001','STARTER','Starter');

INSERT INTO tenants (id, slug, name, plan_id, status) VALUES
  ('01900000-0000-7000-8000-0000000000a1','tenant-a','Tenant A','01900000-0000-7000-8000-000000000001','ACTIVE'),
  ('01900000-0000-7000-8000-0000000000b1','tenant-b','Tenant B','01900000-0000-7000-8000-000000000001','ACTIVE');

INSERT INTO companies (id, tenant_id, legal_name, display_name, status) VALUES
  ('01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a1','PT A','PT A','ACTIVE'),
  ('01900000-0000-7000-8000-0000000000b2','01900000-0000-7000-8000-0000000000b1','PT B','PT B','ACTIVE');

INSERT INTO channels (id, tenant_id, company_id, code, name) VALUES
  ('01900000-0000-7000-8000-0000000000a3','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','WEBSITE','Web A'),
  ('01900000-0000-7000-8000-0000000000b3','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','WEBSITE','Web B');

INSERT INTO storefronts (id, tenant_id, company_id, channel_id, name) VALUES
  ('01900000-0000-7000-8000-0000000000a4','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a3','SF A'),
  ('01900000-0000-7000-8000-0000000000b4','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','01900000-0000-7000-8000-0000000000b3','SF B');

INSERT INTO users (id, email_normalized, display_name, status) VALUES
  ('01900000-0000-7000-8000-0000000000c1','u1@example.test','User One','ACTIVE'),
  ('01900000-0000-7000-8000-0000000000c2','u2@example.test','User Two','ACTIVE');

INSERT INTO roles (id, tenant_id, key, name) VALUES
  ('01900000-0000-7000-8000-0000000000d1','01900000-0000-7000-8000-0000000000a1','owner','Owner');

INSERT INTO permissions (id, key, category, description, available_from, is_platform_only) VALUES
  ('01900000-0000-7000-8000-0000000000e1','tenant.company.read','tenancy','Baca company','R0',false),
  ('01900000-0000-7000-8000-0000000000e2','platform.tenant.provision','platform','Provision tenant','R0',true);

INSERT INTO module_definitions (id, module_key, scope, default_state, available_from) VALUES
  ('01900000-0000-7000-8000-0000000000f1','catalog','COMPANY','ACTIVE','R0'),
  ('01900000-0000-7000-8000-0000000000f2','analytics','TENANT','DISABLED','R0');

INSERT INTO config_parameter_definitions (id, parameter_key, scope, value_type, default_value, available_from) VALUES
  ('01900000-0000-7000-8000-000000000101','tax.default_rate','COMPANY','DECIMAL','{"v":0.11}'::jsonb,'R0');

INSERT INTO branches (id, tenant_id, company_id, code, name) VALUES
  ('01900000-0000-7000-8000-0000000000a5','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','HQ','HQ A'),
  ('01900000-0000-7000-8000-0000000000b5','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','HQ','HQ B');

INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at) VALUES
  ('01900000-0000-7000-8000-0000000000a6','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000a4','a.example.test','CUSTOM','ACTIVE',true, now());

\echo '=== S-01 dua assignment TENANT identik harus DITOLAK ==='
INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type)
  VALUES ('01900000-0000-7000-8000-000000000201','01900000-0000-7000-8000-0000000000a1',NULL,'01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','TENANT');
INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type)
  VALUES ('01900000-0000-7000-8000-000000000202','01900000-0000-7000-8000-0000000000a1',NULL,'01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','TENANT');

\echo '=== S-02 setelah satu dicabut, insert baru harus DITERIMA ==='
UPDATE role_assignments SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-000000000201';
INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type)
  VALUES ('01900000-0000-7000-8000-000000000203','01900000-0000-7000-8000-0000000000a1',NULL,'01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','TENANT');

\echo '=== S-03 permission platform-only ke role tenant harus DITOLAK (trigger M2) ==='
INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope)
  VALUES ('01900000-0000-7000-8000-000000000301','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000d1','platform.tenant.provision','TENANT');

\echo '=== S-04 permission_key tak terdaftar harus DITOLAK (FK) ==='
INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope)
  VALUES ('01900000-0000-7000-8000-000000000302','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000d1','ghost.permission','TENANT');

\echo '=== S-04b permission sah harus DITERIMA ==='
INSERT INTO role_permissions (id, tenant_id, role_id, permission_key, scope)
  VALUES ('01900000-0000-7000-8000-000000000303','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000d1','tenant.company.read','TENANT');

\echo '=== S-05 scope BRANCH menunjuk cabang company lain harus DITOLAK (FK komposit M3) ==='
INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, branch_id)
  VALUES ('01900000-0000-7000-8000-000000000304','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','BRANCH','01900000-0000-7000-8000-0000000000b5');

\echo '=== S-05b scope BRANCH cabang sendiri harus DITERIMA ==='
INSERT INTO role_assignments (id, tenant_id, company_id, user_id, role_id, scope_type, branch_id)
  VALUES ('01900000-0000-7000-8000-000000000305','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000c1','01900000-0000-7000-8000-0000000000d1','BRANCH','01900000-0000-7000-8000-0000000000a5');

\echo '=== S-08 UPDATE audit_logs harus DITOLAK (trigger append-only) ==='
INSERT INTO audit_logs (id, tenant_id, company_id, actor_type, action, resource_type, correlation_id)
  VALUES ('01900000-0000-7000-8000-000000000401','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','USER','company.create','company','01900000-0000-7000-8000-000000000402');
UPDATE audit_logs SET action = 'tampered' WHERE id = '01900000-0000-7000-8000-000000000401';

\echo '=== S-09 UPDATE fiscal_year_start_month setelah dikunci harus DITOLAK ==='
UPDATE companies SET fiscal_year_locked_at = now() WHERE id = '01900000-0000-7000-8000-0000000000a2';
UPDATE companies SET fiscal_year_start_month = 7 WHERE id = '01900000-0000-7000-8000-0000000000a2';

\echo '=== S-10 module_settings company_id NULL untuk modul COMPANY harus DITOLAK ==='
INSERT INTO module_settings (id, tenant_id, company_id, module_key, state)
  VALUES ('01900000-0000-7000-8000-000000000501','01900000-0000-7000-8000-0000000000a1',NULL,'catalog','ACTIVE');

\echo '=== S-10b module_settings company_id NULL untuk modul TENANT harus DITERIMA ==='
INSERT INTO module_settings (id, tenant_id, company_id, module_key, state)
  VALUES ('01900000-0000-7000-8000-000000000502','01900000-0000-7000-8000-0000000000a1',NULL,'analytics','ACTIVE');

\echo '=== S-11 domain unik global: tenant B mengklaim host tenant A harus DITOLAK ==='
INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at)
  VALUES ('01900000-0000-7000-8000-000000000601','01900000-0000-7000-8000-0000000000b1','01900000-0000-7000-8000-0000000000b2','01900000-0000-7000-8000-0000000000b4','a.example.test','CUSTOM','ACTIVE',true, now());

\echo '=== S-12 domain menunjuk storefront company lain harus DITOLAK (FK komposit) ==='
INSERT INTO storefront_domains (id, tenant_id, company_id, storefront_id, domain, domain_type, status, is_primary, activated_at)
  VALUES ('01900000-0000-7000-8000-000000000602','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','01900000-0000-7000-8000-0000000000b4','x.example.test','CUSTOM','ACTIVE',true, now());

\echo '=== S-13 session PLATFORM dengan tenant_id harus DITOLAK (CHECK) ==='
INSERT INTO sessions (id, user_id, audience, tenant_id, token_hash, csrf_secret_hash, expires_at)
  VALUES ('01900000-0000-7000-8000-000000000701','01900000-0000-7000-8000-0000000000c1','PLATFORM','01900000-0000-7000-8000-0000000000a1','t1','c1', now() + interval '1 day');

\echo '=== S-14 idempotency unik per (tenant, operation, key) harus DITOLAK ==='
INSERT INTO idempotency_records (id, tenant_id, company_id, operation, idempotency_key, request_hash, expires_at)
  VALUES ('01900000-0000-7000-8000-000000000801','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','payment.recordReceipt','01900000-0000-7000-8000-000000000802','h1', now() + interval '1 day');
INSERT INTO idempotency_records (id, tenant_id, company_id, operation, idempotency_key, request_hash, expires_at)
  VALUES ('01900000-0000-7000-8000-000000000803','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','payment.recordReceipt','01900000-0000-7000-8000-000000000802','h2', now() + interval '1 day');

\echo '=== S-15 outbox_events: ubah payload harus DITOLAK, ubah status harus DITERIMA ==='
INSERT INTO outbox_events (id, tenant_id, company_id, event_type, aggregate_type, aggregate_id, payload, occurred_at)
  VALUES ('01900000-0000-7000-8000-000000000901','01900000-0000-7000-8000-0000000000a1','01900000-0000-7000-8000-0000000000a2','company.created','company','01900000-0000-7000-8000-0000000000a2','{"a":1}'::jsonb, now());
UPDATE outbox_events SET payload = '{"a":2}'::jsonb WHERE id = '01900000-0000-7000-8000-000000000901';
UPDATE outbox_events SET status = 'PUBLISHED', published_at = now() WHERE id = '01900000-0000-7000-8000-000000000901';

\echo '=== S-16 resolver host ACTIVE harus 1 baris, host tak dikenal 0 baris ==='
SELECT 'resolver_active' AS uji, count(*) FROM resolve_storefront_by_host('a.example.test');
SELECT 'resolver_unknown' AS uji, count(*) FROM resolve_storefront_by_host('nope.example.test');
