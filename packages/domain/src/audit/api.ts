/**
 * Membaca audit log tenant — kontrak R1a `16` §3 (FR-008, SCR-033).
 *
 * Jangkauan tenant hanya untuk grant `audit.read` `TENANT` yang di-assign `TENANT`; selebihnya
 * company aktif (ADR-0041). Transaksinya dibuka tanpa `app.company_id`, karena RLS
 * menyembunyikan assignment `TENANT`, company lain, dan baris tingkat tenant dari konteks company.
 */
import type { PoolClient } from 'pg';
import { AppError, forbidden, isUuid } from '@solva/shared';
import { MAX_EXPORT_ROWS, csv, raw, text } from '../accounting/csv.js';
import type { ReportExport } from '../accounting/report-export.js';
import { journalNumbersOf } from '../accounting/journal.js';
import { skuLabelsForInventory } from '../catalog/inventory-lock.js';
import {
  FieldErrors,
  checkUuid,
  mapDatabaseError,
  requireCompanyScope,
  requirePermission,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall } from '../catalog/mutation.js';
import { withResolvedContext } from '../context/resolve.js';
import { fulfillmentNumbers } from '../fulfillment/fulfillments.js';
import { DATE_RE, inventoryDocumentNumbers, pageArgs } from '../inventory/doc-common.js';
import { warehouseLabels } from '../inventory/reservations.js';
import { orderIdsOfDeliveries } from '../fulfillment/shipments.js';
import { getOrderNumbers } from '../order/payment-ops.js';
import { orderIdsOfPaymentDocuments } from '../payment/payments.js';
import { purchasingDocumentNumbers } from '../purchasing/common.js';
import { userNames } from '../rbac/enforce.js';
import { auditStaff } from './audit.js';
import {
  AUDIT_ACTIONS,
  AUDIT_CATEGORIES,
  AUDIT_FIELDS,
  AUDIT_FLAGS,
  CHANGED_LABELS,
  codeLabel,
} from './registry.js';
import type { AuditActionSpec, AuditCategory, AuditFieldKey } from './registry.js';

const READ = 'audit.read';
const EXPORT = 'export.create';
const COST_READ = 'inventory.cost.read';
const MAX_DAYS = 366;
const EXPORT_BATCH = 2_000;

export interface AuditFilter {
  readonly companyId?: string | null;
  readonly actorId?: string | null;
  readonly category?: string | null;
  readonly action?: string | null;
  readonly flag?: string | null;
  /** Tanggal di zona waktu company aktif, inklusif. */
  readonly from: string;
  readonly to: string;
}

export interface AuditField {
  readonly key: string;
  readonly label: string;
  readonly before: string | null;
  readonly after: string | null;
}

export interface AuditItem {
  readonly id: string;
  readonly at: string;
  readonly actorType: string;
  readonly actorName: string;
  readonly category: AuditCategory | null;
  readonly categoryLabel: string | null;
  readonly action: string;
  /** Kata kerja untuk kalimat "{pelaku} {actionLabel} {resourceNumber}". */
  readonly actionLabel: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly resourceNumber: string | null;
  /** Pesanan di balik payment, refund, bukti, atau pengiriman; `null` bila tidak ada. */
  readonly orderNumber: string | null;
  readonly companyId: string | null;
  readonly companyName: string | null;
  readonly flags: readonly { readonly code: string; readonly label: string }[];
  /** `false` = rincian disembunyikan: tanpa izin baca modulnya di company baris itu. */
  readonly detailVisible: boolean;
  /** Ada nilai persediaan yang disembunyikan (`inventory.cost.read`). */
  readonly costHidden: boolean;
  readonly fields: readonly AuditField[];
}

export interface AuditPage {
  /** Pelihat boleh melihat semua company di tenant. */
  readonly tenantWide: boolean;
  readonly companies: readonly { readonly id: string; readonly name: string }[];
  readonly items: readonly AuditItem[];
  readonly nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Jangkauan dan izin
// ---------------------------------------------------------------------------

interface Access {
  readonly tenantWide: boolean;
  /** Izin dengan scope efektif minimal COMPANY dan keanggotaan ACTIVE di company itu. */
  readonly can: (companyId: string, permission: string) => boolean;
  /** Izin dengan scope efektif TENANT. */
  readonly canTenant: (permission: string) => boolean;
}

/**
 * Scope efektif = yang lebih sempit antara grant dan assignment (R0 `05` §1). Dibaca langsung
 * dari assignment, karena konteks permintaan tidak menyimpan scope assignment-nya.
 */
async function loadAccess(tx: PoolClient, scope: CompanyScope): Promise<Access> {
  const { rows } = await tx.query<{
    permission_key: string;
    company_id: string | null;
    tenant_grant: boolean;
  }>(
    `SELECT rp.permission_key, ra.company_id, bool_or(rp.scope = 'TENANT') AS tenant_grant
       FROM role_assignments ra
       JOIN role_permissions rp ON rp.tenant_id = ra.tenant_id AND rp.role_id = ra.role_id
      WHERE ra.tenant_id = $1 AND ra.user_id = $2 AND ra.revoked_at IS NULL
        AND ra.scope_type IN ('TENANT', 'COMPANY') AND rp.scope IN ('TENANT', 'COMPANY')
      GROUP BY rp.permission_key, ra.company_id`,
    [scope.tenantId, scope.userId],
  );
  const { rows: members } = await tx.query<{ company_id: string }>(
    `SELECT company_id FROM company_memberships
      WHERE tenant_id = $1 AND user_id = $2 AND status = 'ACTIVE'`,
    [scope.tenantId, scope.userId],
  );
  const everywhere = new Set<string>();
  const tenant = new Set<string>();
  const byCompany = new Set<string>();
  for (const r of rows) {
    if (r.company_id === null) {
      everywhere.add(r.permission_key);
      if (r.tenant_grant) tenant.add(r.permission_key);
    } else byCompany.add(`${r.company_id}|${r.permission_key}`);
  }
  const member = new Set(members.map((m) => m.company_id));
  return {
    tenantWide: tenant.has(READ),
    can: (companyId, permission) =>
      member.has(companyId) &&
      (everywhere.has(permission) || byCompany.has(`${companyId}|${permission}`)),
    canTenant: (permission) => tenant.has(permission),
  };
}

const setCompany = (tx: PoolClient, companyId: string): Promise<unknown> =>
  tx.query(`SELECT set_config('app.company_id', $1, true)`, [companyId]);

/**
 * Transaksi baca audit: tanpa konteks company untuk jangkauan tenant, dengan konteks company
 * aktif untuk selebihnya.
 */
async function readAudit<T>(
  call: DomainCall,
  validate: (errors: FieldErrors) => void,
  fn: (tx: PoolClient, scope: CompanyScope, access: Access) => Promise<T>,
): Promise<T> {
  const scope = requireCompanyScope(call.ctx);
  requirePermission(call.ctx, READ);
  const errors = new FieldErrors();
  validate(errors);
  errors.throwIfAny(scope.correlationId);
  try {
    return await withResolvedContext(
      call.pool,
      { ...call.ctx, companyId: null },
      async (tx) => {
        const access = await loadAccess(tx, scope);
        if (!access.tenantWide) {
          if (!access.can(scope.companyId, READ)) {
            throw forbidden(scope.correlationId, 'Tidak berhak melakukan tindakan ini');
          }
          await setCompany(tx, scope.companyId);
        }
        return fn(tx, scope, access);
      },
      'snapshot',
    );
  } catch (error) {
    return mapDatabaseError(error, scope.correlationId);
  }
}

// ---------------------------------------------------------------------------
// Filter
// ---------------------------------------------------------------------------

const given = <T>(v: T | null | undefined): v is T => v !== undefined && v !== null;

function checkFilter(errors: FieldErrors, f: AuditFilter): void {
  checkUuid(errors, 'companyId', f.companyId, true);
  checkUuid(errors, 'actorId', f.actorId, true);
  if (given(f.category) && !Object.hasOwn(AUDIT_CATEGORIES, f.category))
    errors.add('category', 'Kelompok tidak dikenal');
  if (given(f.action) && !Object.hasOwn(AUDIT_ACTIONS, f.action))
    errors.add('action', 'Aksi tidak dikenal');
  if (given(f.flag) && !Object.hasOwn(AUDIT_FLAGS, f.flag))
    errors.add('flag', 'Tanda tidak dikenal');
  const at = (field: 'from' | 'to'): number | null => {
    const v = f[field];
    const ms = typeof v === 'string' && DATE_RE.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
    if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== v) {
      errors.add(field, 'Tanggal YYYY-MM-DD');
      return null;
    }
    return ms;
  };
  const from = at('from');
  const to = at('to');
  if (from === null || to === null) return;
  if (from > to) errors.add('to', 'Tidak boleh sebelum tanggal awal');
  else if ((to - from) / 86_400_000 + 1 > MAX_DAYS)
    errors.add('to', `Rentang paling lama ${String(MAX_DAYS)} hari`);
}

/** Company yang boleh dibaca; `null` = seluruh tenant. */
async function companyFilter(
  tx: PoolClient,
  scope: CompanyScope,
  access: Access,
  requested: string | null | undefined,
): Promise<string | null> {
  const id = requested?.toLowerCase() ?? null;
  if (!access.tenantWide) {
    if (id !== null && id !== scope.companyId) {
      throw forbidden(scope.correlationId, 'Tidak berhak atas company ini');
    }
    return scope.companyId;
  }
  if (id === null) return null;
  const { rowCount } = await tx.query(`SELECT 1 FROM companies WHERE tenant_id = $1 AND id = $2`, [
    scope.tenantId,
    id,
  ]);
  if (!rowCount) throw forbidden(scope.correlationId, 'Tidak berhak atas company ini');
  return id;
}

interface AuditRow {
  id: string;
  company_id: string | null;
  actor_type: string;
  actor_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  before_snapshot: Record<string, unknown> | null;
  after_snapshot: Record<string, unknown> | null;
  flags: string[];
  created_at: Date;
}

interface Bounds {
  readonly start: string;
  readonly end: string;
  readonly timezone: string;
}

/**
 * Batas waktu dari tanggal di zona waktu company aktif, dihitung lebih dulu supaya perencana kueri
 * melihat rentang yang sebenarnya. Urutan selalu dibaca dari indeks: tanpa ini statistik yang
 * tertinggal membuat PostgreSQL mengurutkan seluruh audit log tenant untuk satu halaman.
 */
async function prepareRange(tx: PoolClient, scope: CompanyScope, f: AuditFilter): Promise<Bounds> {
  await tx.query('SET LOCAL enable_bitmapscan = off');
  await tx.query('SET LOCAL enable_seqscan = off');
  await tx.query('SET LOCAL enable_sort = off');
  await tx.query('SET LOCAL jit = off');
  const { rows } = await tx.query<Bounds>(
    `SELECT (($3::date)::timestamp AT TIME ZONE timezone)::text AS start,
            (($4::date + 1)::timestamp AT TIME ZONE timezone)::text AS "end", timezone
       FROM companies WHERE tenant_id = $1 AND id = $2`,
    [scope.tenantId, scope.companyId, f.from, f.to],
  );
  return rows[0] as Bounds;
}

async function findRows(
  tx: PoolClient,
  scope: CompanyScope,
  companyId: string | null,
  f: AuditFilter,
  bounds: Bounds,
  cursor: string | null,
  limit: number,
): Promise<AuditRow[]> {
  const actions = given(f.action)
    ? [f.action].filter(
        (a) =>
          !given(f.category) ||
          AUDIT_ACTIONS[a as keyof typeof AUDIT_ACTIONS].category === f.category,
      )
    : given(f.category)
      ? Object.entries(AUDIT_ACTIONS)
          .filter(([, s]) => s.category === f.category)
          .map(([a]) => a)
      : null;
  const params: unknown[] = [scope.tenantId, bounds.start, bounds.end];
  const where: string[] = [];
  const add = (sql: (p: string) => string, value: unknown): void => {
    params.push(value);
    where.push(sql(`$${String(params.length)}`));
  };
  // Hanya syarat yang dipakai yang masuk ke SQL, supaya indeksnya terpilih.
  if (companyId !== null) add((p) => `a.company_id = ${p}`, companyId);
  if (given(f.actorId)) add((p) => `a.actor_id = ${p}`, f.actorId.toLowerCase());
  if (actions !== null) add((p) => `a.action = ANY(${p}::text[])`, actions);
  if (given(f.flag)) {
    where.push(`a.flags <> '{}'`);
    add((p) => `${p} = ANY(a.flags)`, f.flag);
  }
  if (cursor !== null) {
    add(
      (p) =>
        `(a.created_at, a.id) < (SELECT c.created_at, c.id FROM audit_logs c
           WHERE c.tenant_id = $1 AND c.id = ${p})`,
      cursor,
    );
  }
  params.push(limit);
  const { rows } = await tx.query<AuditRow>(
    `SELECT a.id, a.company_id, a.actor_type, a.actor_id, a.action, a.resource_type, a.resource_id,
            a.before_snapshot, a.after_snapshot, a.flags, a.created_at
       FROM audit_logs a
      WHERE a.tenant_id = $1
        AND a.created_at >= $2::timestamptz AND a.created_at < $3::timestamptz
        ${where.map((w) => `AND ${w}`).join('\n        ')}
      ORDER BY a.created_at DESC, a.id DESC LIMIT $${String(params.length)}`,
    params,
  );
  return rows;
}

// ---------------------------------------------------------------------------
// Tampilan
// ---------------------------------------------------------------------------

interface Labels {
  readonly timeZone: string;
  readonly numbers: Map<string, string>;
  /** Id dokumen → nomor pesanannya. */
  readonly orders: Map<string, string>;
  readonly warehouses: Map<string, { readonly code: string; readonly name: string }>;
  readonly skus: Map<string, { readonly skuCode: string; readonly name: string }>;
}

const specOf = (action: string): AuditActionSpec | undefined =>
  Object.hasOwn(AUDIT_ACTIONS, action)
    ? AUDIT_ACTIONS[action as keyof typeof AUDIT_ACTIONS]
    : undefined;

function idsOf(rows: readonly AuditRow[], kind: 'warehouse' | 'sku'): string[] {
  const out = new Set<string>();
  for (const r of rows) {
    for (const key of specOf(r.action)?.keys ?? []) {
      if (AUDIT_FIELDS[key].kind !== kind) continue;
      for (const snapshot of [r.before_snapshot, r.after_snapshot]) {
        const v = snapshot?.[key];
        for (const id of Array.isArray(v) ? v : [v])
          if (typeof id === 'string' && isUuid(id)) out.add(id);
      }
    }
  }
  return [...out];
}

/** Nomor dokumen, gudang, dan barang lewat service modulnya, per company baris. */
async function loadLabels(
  tx: PoolClient,
  rows: readonly AuditRow[],
  tenantWide: boolean,
  timeZone: string,
): Promise<Labels> {
  const labels: Labels = {
    timeZone,
    numbers: new Map(),
    orders: new Map(),
    warehouses: new Map(),
    skus: new Map(),
  };
  const byCompany = new Map<string, AuditRow[]>();
  for (const r of rows) {
    if (r.company_id === null) continue;
    const list = byCompany.get(r.company_id) ?? [];
    list.push(r);
    byCompany.set(r.company_id, list);
  }
  const merge = <V>(into: Map<string, V>, from: ReadonlyMap<string, V>): void => {
    for (const [k, v] of from) into.set(k, v);
  };
  for (const [companyId, own] of byCompany) {
    if (tenantWide) await setCompany(tx, companyId);
    const of = (...types: string[]): string[] => [
      ...new Set(
        own
          .filter((r) => types.includes(r.resource_type) && r.resource_id !== null)
          .map((r) => r.resource_id as string),
      ),
    ];
    merge(labels.numbers, await getOrderNumbers(tx, of('order')));
    merge(labels.numbers, await fulfillmentNumbers(tx, of('fulfillment')));
    const orderOf = new Map([
      ...(await orderIdsOfPaymentDocuments(
        tx,
        of('payment', 'payment_proof', 'refund', 'refund_proof'),
      )),
      ...(await orderIdsOfDeliveries(tx, of('shipment', 'fulfillment'))),
    ]);
    const orderNumbers = await getOrderNumbers(tx, [...new Set(orderOf.values())]);
    for (const [id, orderId] of orderOf) {
      const number = orderNumbers.get(orderId);
      if (number !== undefined) labels.orders.set(id, number);
    }
    merge(
      labels.numbers,
      await inventoryDocumentNumbers(tx, of('inventory_adjustment', 'stock_count')),
    );
    merge(
      labels.numbers,
      await purchasingDocumentNumbers(
        tx,
        of('purchase_order', 'goods_receipt', 'supplier_bill', 'supplier_payment'),
      ),
    );
    merge(labels.numbers, await journalNumbersOf(tx, companyId, of('journal_entry')));
    merge(labels.warehouses, await warehouseLabels(tx, idsOf(own, 'warehouse')));
    merge(labels.skus, await skuLabelsForInventory(tx, idsOf(own, 'sku')));
  }
  if (tenantWide) await setCompany(tx, '');
  return labels;
}

/** `1234500.5000` → `1.234.500,5`. Bukan angka → apa adanya. */
function decimal(v: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(v);
  if (m === null) return v;
  const whole = (m[2] as string).replace(/\B(?=(\d{3})+$)/g, '.');
  const fraction = (m[3] ?? '').replace(/0+$/, '');
  return `${m[1] as string}${whole}${fraction === '' ? '' : `,${fraction}`}`;
}

const money = (v: string): string => decimal(v).replace(/^(-?)/, '$1Rp');
/** `29 Des 2026, 00.30` di zona waktu company aktif. */
function localTime(iso: string, timeZone: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : new Intl.DateTimeFormat('id-ID', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone,
      }).format(at);
}

const shortId = (id: string): string => id.slice(-8);

/** Nilai snapshot → teks. Objek yang tidak dikenal tidak pernah keluar mentah. */
function render(key: AuditFieldKey, value: unknown, labels: Labels): string | null {
  if (value === undefined || value === null) return null;
  const kind = AUDIT_FIELDS[key].kind;
  const scalar = typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
  const each = (fn: (v: string) => string): string | null => {
    const list = (Array.isArray(value) ? value : [value]).filter(
      (v): v is string => typeof v === 'string',
    );
    return list.length === 0 ? null : list.map(fn).join(', ');
  };
  switch (kind) {
    case 'internal':
      return null;
    case 'bool':
      return value === true ? 'Ya' : value === false ? 'Tidak' : null;
    case 'status':
    case 'purpose':
    case 'report':
    case 'lineType':
    case 'category':
    case 'action':
      return scalar === undefined ? null : (codeLabel(kind, scalar) ?? scalar);
    case 'instant':
      return scalar === undefined ? null : localTime(scalar, labels.timeZone);
    case 'number':
      return scalar === undefined ? null : decimal(scalar);
    case 'money':
    case 'cost':
      return scalar === undefined ? null : money(scalar);
    case 'count':
      return Array.isArray(value) ? String(value.length) : null;
    case 'fields':
      return each((v) => CHANGED_LABELS[v] ?? 'lainnya');
    case 'warehouse':
      return each((v) => labels.warehouses.get(v)?.code ?? shortId(v));
    case 'sku':
      return each((v) => {
        const s = labels.skus.get(v);
        return s === undefined ? shortId(v) : `${s.skuCode} ${s.name}`;
      });
    case 'totals': {
      const t = value as { debit?: unknown; credit?: unknown; lines?: unknown };
      if (typeof t.debit !== 'string' || typeof t.credit !== 'string') return null;
      return `${String(Number(t.lines))} baris, debit ${money(t.debit)}, kredit ${money(t.credit)}`;
    }
    case 'text':
      return scalar ?? null;
  }
}

function present(
  r: AuditRow,
  access: Access,
  labels: Labels,
  names: ReadonlyMap<string, string>,
  companies: ReadonlyMap<string, string>,
): AuditItem {
  const spec = specOf(r.action);
  const permission = spec === undefined ? undefined : AUDIT_CATEGORIES[spec.category].permission;
  const allowed = (key: string): boolean => r.company_id !== null && access.can(r.company_id, key);
  const detailVisible = permission === null || (permission !== undefined && allowed(permission));
  const costVisible = allowed(COST_READ);
  let costHidden = false;
  const fields: AuditField[] = [];
  if (detailVisible) {
    for (const key of spec?.keys ?? []) {
      const before = render(key, r.before_snapshot?.[key], labels);
      const after = render(key, r.after_snapshot?.[key], labels);
      if (before === null && after === null) continue;
      if (AUDIT_FIELDS[key].kind === 'cost' && !costVisible) {
        costHidden = true;
        continue;
      }
      fields.push({ key, label: AUDIT_FIELDS[key].label, before, after });
    }
  }
  return {
    id: r.id,
    at: r.created_at.toISOString(),
    actorType: r.actor_type,
    actorName:
      r.actor_type === 'USER'
        ? (names.get(r.actor_id ?? '') ?? 'Pengguna')
        : r.actor_type === 'PLATFORM_OPERATOR'
          ? 'Operator platform'
          : r.actor_type === 'CUSTOMER'
            ? 'Customer'
            : 'Sistem',
    category: spec?.category ?? null,
    categoryLabel: spec === undefined ? null : AUDIT_CATEGORIES[spec.category].label,
    action: r.action,
    actionLabel: spec?.label ?? r.action,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    resourceNumber: r.resource_id === null ? null : (labels.numbers.get(r.resource_id) ?? null),
    orderNumber: r.resource_id === null ? null : (labels.orders.get(r.resource_id) ?? null),
    companyId: r.company_id,
    companyName: r.company_id === null ? null : (companies.get(r.company_id) ?? null),
    flags: r.flags.map((code) => ({ code, label: AUDIT_FLAGS[code] ?? code })),
    detailVisible,
    costHidden,
    fields,
  };
}

async function companyNames(
  tx: PoolClient,
  scope: CompanyScope,
  access: Access,
): Promise<Map<string, string>> {
  const { rows } = await tx.query<{ id: string; display_name: string }>(
    `SELECT id, display_name FROM companies
      WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY display_name, id`,
    [scope.tenantId, access.tenantWide ? null : scope.companyId],
  );
  return new Map(rows.map((r) => [r.id, r.display_name]));
}

async function presentAll(
  tx: PoolClient,
  rows: readonly AuditRow[],
  access: Access,
  companies: ReadonlyMap<string, string>,
  timeZone: string,
): Promise<AuditItem[]> {
  const labels = await loadLabels(tx, rows, access.tenantWide, timeZone);
  const names = await userNames(
    tx,
    rows.map((r) => r.actor_id),
  );
  return rows.map((r) => present(r, access, labels, names, companies));
}

// ---------------------------------------------------------------------------
// Procedure
// ---------------------------------------------------------------------------

/** `audit.list` — terbaru dulu. */
export function listAudit(
  call: DomainCall,
  input: AuditFilter & { readonly cursor?: unknown; readonly limit?: unknown },
): Promise<AuditPage> {
  let page = { cursor: null as string | null, limit: 50 };
  return readAudit(
    call,
    (errors) => {
      checkFilter(errors, input);
      page = pageArgs(errors, input);
    },
    async (tx, scope, access) => {
      const companyId = await companyFilter(tx, scope, access, input.companyId);
      const companies = await companyNames(tx, scope, access);
      const bounds = await prepareRange(tx, scope, input);
      const rows = await findRows(tx, scope, companyId, input, bounds, page.cursor, page.limit + 1);
      const items = await presentAll(
        tx,
        rows.slice(0, page.limit),
        access,
        companies,
        bounds.timezone,
      );
      return {
        tenantWide: access.tenantWide,
        companies: [...companies].map(([id, name]) => ({ id, name })),
        items,
        nextCursor: rows.length > page.limit ? (items.at(-1) as AuditItem).id : null,
      };
    },
  );
}

/** `audit.actors` — semua yang pernah menjadi anggota, termasuk yang aksesnya dicabut. */
export function listAuditActors(
  call: DomainCall,
): Promise<{ readonly items: readonly { readonly id: string; readonly name: string }[] }> {
  return readAudit(
    call,
    () => {},
    async (tx, scope, access) => {
      const { rows } = await tx.query<{ user_id: string }>(
        access.tenantWide
          ? `SELECT user_id FROM tenant_memberships WHERE tenant_id = $1 AND status <> 'INVITED'`
          : `SELECT user_id FROM company_memberships
              WHERE tenant_id = $1 AND company_id = $2 AND status <> 'INVITED'`,
        access.tenantWide ? [scope.tenantId] : [scope.tenantId, scope.companyId],
      );
      const names = await userNames(
        tx,
        rows.map((r) => r.user_id),
      );
      return {
        items: [...names]
          .map(([id, name]) => ({ id, name }))
          .sort((a, b) => a.name.localeCompare(b.name, 'id') || (a.id < b.id ? -1 : 1)),
      };
    },
  );
}

const CSV_HEADER = [
  'waktu_utc',
  'company',
  'jenis_pelaku',
  'pelaku',
  'kelompok',
  'aksi',
  'kode_aksi',
  'jenis_dokumen',
  'nomor_dokumen',
  'id_dokumen',
  'nomor_pesanan',
  'tanda',
  'sebelum',
  'sesudah',
  'rincian',
];

const side = (item: AuditItem, which: 'before' | 'after'): string =>
  item.fields
    .filter((f) => f[which] !== null)
    .map((f) => `${f.label}: ${f[which] as string}`)
    .join('; ');

const csvRow = (i: AuditItem): string[] => [
  raw(i.at),
  text(i.companyName),
  text(i.actorType),
  text(i.actorName),
  text(i.categoryLabel),
  text(i.actionLabel),
  text(i.action),
  text(i.resourceType),
  text(i.resourceNumber),
  text(i.resourceId),
  text(i.orderNumber),
  text(i.flags.map((f) => f.label).join(', ')),
  text(side(i, 'before')),
  text(side(i, 'after')),
  text(
    !i.detailVisible
      ? 'Rincian disembunyikan'
      : i.costHidden
        ? 'Nilai persediaan disembunyikan'
        : '',
  ),
];

/** `audit.exportCsv` — filter dan penyamaran yang sama dengan daftar; diaudit. */
export function exportAudit(call: DomainCall, input: AuditFilter): Promise<ReportExport> {
  return readAudit(
    call,
    (errors) => checkFilter(errors, input),
    async (tx, scope, access) => {
      const companyId = await companyFilter(tx, scope, access, input.companyId);
      // Seluruh tenant hanya bila hak ekspornya juga seluas tenant.
      if (!access.canTenant(EXPORT) && !(companyId !== null && access.can(companyId, EXPORT))) {
        throw forbidden(scope.correlationId, 'Tidak berhak mengunduh audit log ini');
      }
      const companies = await companyNames(tx, scope, access);
      const bounds = await prepareRange(tx, scope, input);
      // Per potongan: baris mentahnya tidak ditahan di memori sampai berkas selesai.
      const lines: string[][] = [];
      let cursor: string | null = null;
      do {
        const rows = await findRows(tx, scope, companyId, input, bounds, cursor, EXPORT_BATCH);
        if (lines.length + rows.length > MAX_EXPORT_ROWS) {
          throw new AppError(
            'VALIDATION_FAILED',
            'Audit log lebih dari 50.000 baris; persempit tanggal atau filternya',
            scope.correlationId,
            {
              reason: 'EXPORT_TOO_LARGE',
              maxRows: MAX_EXPORT_ROWS,
            },
          );
        }
        for (const item of await presentAll(tx, rows, access, companies, bounds.timezone))
          lines.push(csvRow(item));
        cursor = rows.length === EXPORT_BATCH ? (rows.at(-1) as AuditRow).id : null;
      } while (cursor !== null);
      await auditStaff(
        tx,
        scope,
        'audit.exported',
        { type: 'company', id: scope.companyId },
        {
          after: {
            from: input.from,
            to: input.to,
            rowCount: lines.length,
            allCompanies: companyId === null,
            companyId,
            actorId: input.actorId ?? null,
            category: input.category ?? null,
            filterAction: input.action ?? null,
            flag: input.flag ?? null,
          },
        },
      );
      return {
        filename: `audit-log_${input.from}_${input.to}.csv`,
        contentType: 'text/csv' as const,
        rowCount: lines.length,
        content: csv(CSV_HEADER, lines, null),
      };
    },
  );
}
