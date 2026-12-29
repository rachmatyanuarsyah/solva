/**
 * Consent pengunjung — kontrak R1a `17` §3 (FR-139).
 *
 * Klien hanya mengirim pilihan. Subjek, penerima, dan teks buktinya selalu dari server [K].
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError, isUuid, uuidv7 } from '@solva/shared';
import type { DeploymentEnv } from '../accounting/policy.js';
import { writeAudit } from '../audit/audit.js';
import { checkUuid, mapDatabaseError, runMutation, runQuery } from '../catalog/mutation.js';
import type { DomainCall } from '../catalog/mutation.js';
import {
  withStorefrontContext,
  withStorefrontWriteContext,
  type StorefrontSite,
} from '../storefront/sites.js';
import { eraseSubjectIdentity, lockSubject, readOrderAttribution } from './attribution.js';
import type { OrderAttribution } from './attribution.js';
import { CONSENT_CATEGORIES, NOTICE_TEXT_VERSION, buildNotice, recipientsFor } from './notice.js';
import type {
  BuiltNotice,
  ConsentCategory,
  ConsentChoice,
  ConsentNotice,
  Destination,
} from './notice.js';

export interface ConsentCall {
  readonly pool: Pool;
  readonly site: StorefrontSite;
  readonly correlationId: string;
  readonly environment: DeploymentEnv;
}

interface CurrentPolicy extends BuiltNotice {
  readonly version: string;
  readonly active: readonly Destination[];
  readonly tags: readonly { readonly destination: Destination; readonly publicId: string }[];
}

/** Kebijakan yang berlaku; `null` bila tidak ada tujuan aktif di lingkungan ini. */
async function currentPolicy(tx: PoolClient, call: ConsentCall): Promise<CurrentPolicy | null> {
  const { rows } = await tx.query<{
    privacy_policy_url: string;
    policy_version: number;
    destination: Destination;
    public_id: string;
    browser_enabled: boolean;
  }>(
    `SELECT s.privacy_policy_url, s.policy_version, d.destination, d.public_id, d.browser_enabled
       FROM analytics_settings s
       JOIN analytics_destinations d
         ON d.tenant_id = s.tenant_id AND d.company_id = s.company_id
        AND d.storefront_id = s.storefront_id
      WHERE s.tenant_id = $1 AND s.company_id = $2 AND s.storefront_id = $3
        AND d.environment = $4 AND (d.browser_enabled OR d.server_enabled)
      ORDER BY d.destination`,
    [call.site.tenantId, call.site.companyId, call.site.storefrontId, call.environment],
  );
  const first = rows[0];
  if (first === undefined) return null;
  const active = rows.map((r) => r.destination);
  return {
    ...buildNotice(active, first.privacy_policy_url),
    version: `${String(NOTICE_TEXT_VERSION)}.${String(first.policy_version)}`,
    active,
    tags: rows
      .filter((r) => r.browser_enabled)
      .map((r) => ({ destination: r.destination, publicId: r.public_id })),
  };
}

export type ConsentSettings =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly policyVersion: string;
      readonly noticeHash: string;
      readonly notice: ConsentNotice;
      readonly tags: CurrentPolicy['tags'];
    };

/** `storefront.consent.settings` — publik; tanpa secret, kode uji, atau tujuan server. */
export function getConsentSettings(call: ConsentCall): Promise<ConsentSettings> {
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const policy = await currentPolicy(tx, call);
    if (policy === null) return { enabled: false };
    return {
      enabled: true,
      policyVersion: policy.version,
      noticeHash: policy.hash,
      notice: policy.notice,
      tags: policy.tags,
    };
  });
}

export interface RecordConsentInput {
  /** Dari cookie; `null` untuk pengunjung baru. */
  readonly subjectRef?: string | null;
  readonly categories: ConsentChoice;
  readonly policyVersion: string;
  readonly noticeHash: string;
  /**
   * Pengiriman ulang penarikan yang tertunda: hanya mengurangi catatan yang ada, tidak pernah menjadi
   * persetujuan untuk teks atau penerima yang baru [K].
   */
  readonly reduceOnly?: boolean;
}

export interface RecordedConsent {
  /** `null`: tidak ada yang perlu dicatat (menarik persetujuan yang tidak dikenal). */
  readonly subjectRef: string | null;
  readonly categories: ConsentChoice;
  readonly policyVersion: string | null;
  /** Awal masa berlaku 12 bulan; pilihan yang sama tidak memperpanjangnya. */
  readonly grantedAt: string | null;
}

interface OpenRecord {
  id: string;
  categories: ConsentChoice;
  recipients: Destination[];
  policy_version: string;
  notice_hash: string;
  granted_at: Date;
  /** Lewat 12 bulan: pilihan yang sama dicatat ulang (§3.3). */
  expired: boolean;
}

const recorded = (
  subjectRef: string,
  r: Pick<OpenRecord, 'categories' | 'policy_version' | 'granted_at'>,
): RecordedConsent => ({
  subjectRef,
  categories: r.categories,
  policyVersion: r.policy_version,
  grantedAt: r.granted_at.toISOString(),
});

const NOTHING: RecordedConsent = {
  subjectRef: null,
  categories: { analytics: false, marketing: false },
  policyVersion: null,
  grantedAt: null,
};
const some = (c: ConsentChoice): boolean => CONSENT_CATEGORIES.some((k) => c[k]);
const pick = (fn: (k: ConsentCategory) => boolean): ConsentChoice => ({
  analytics: fn('analytics'),
  marketing: fn('marketing'),
});

type NewRecord = Pick<OpenRecord, 'categories' | 'recipients' | 'policy_version' | 'notice_hash'>;
type Site = Pick<StorefrontSite, 'tenantId' | 'companyId' | 'storefrontId'>;

async function openRecord(
  tx: PoolClient,
  site: Site,
  subjectRef: string,
): Promise<OpenRecord | undefined> {
  const { rows } = await tx.query<OpenRecord>(
    `SELECT id, categories, recipients, policy_version, notice_hash, granted_at,
            granted_at <= now() - interval '12 months' AS expired
       FROM consent_records
      WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND subject_ref = $4
        AND withdrawn_at IS NULL`,
    [site.tenantId, site.companyId, site.storefrontId, subjectRef],
  );
  return rows[0];
}

const closeRecord = (tx: PoolClient, id: string): Promise<unknown> =>
  tx.query(
    `UPDATE consent_records SET withdrawn_at = greatest(clock_timestamp(), granted_at)
      WHERE id = $1`,
    [id],
  );

async function insertRecord(
  tx: PoolClient,
  site: Site,
  subjectRef: string,
  next: NewRecord,
): Promise<Date> {
  const { rows } = await tx.query<{ granted_at: Date }>(
    `INSERT INTO consent_records (id, tenant_id, company_id, storefront_id, subject_ref,
        categories, recipients, policy_version, notice_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING granted_at`,
    [
      uuidv7(),
      site.tenantId,
      site.companyId,
      site.storefrontId,
      subjectRef,
      JSON.stringify(next.categories),
      next.recipients,
      next.policy_version,
      next.notice_hash,
    ],
  );
  return rows[0]?.granted_at as Date;
}

/** Hanya mengurangi: penerima dan bukti tetap yang lama. */
const reduced = (old: OpenRecord, choice: ConsentChoice): NewRecord => {
  const categories = pick((k) => old.categories[k] && choice[k]);
  return {
    categories,
    recipients: recipientsFor(categories, old.recipients),
    policy_version: old.policy_version,
    notice_hash: old.notice_hash,
  };
};

function parseChoice(raw: unknown): ConsentChoice | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (CONSENT_CATEGORIES.some((k) => typeof c[k] !== 'boolean')) return null;
  return pick((k) => c[k] === true);
}

/**
 * `storefront.consent.record`.
 *
 * `throttle` hanya untuk persetujuan dan penolakan baru. Penarikan tidak pernah dibatasi (§3.3) dan
 * tetap berlaku walau halaman menampilkan teks lama; permintaan yang menarik satu kategori sambil
 * menambah kategori lain tetap dihitung, dan bila batasnya lewat hanya penarikannya yang dicatat [K].
 */
export async function recordConsent(
  call: ConsentCall & { readonly throttle: (kind: 'grant' | 'refuse') => void },
  input: RecordConsentInput,
): Promise<RecordedConsent> {
  const choice = parseChoice(input.categories);
  const given = input.subjectRef ?? null;
  if (choice === null || (given !== null && !isUuid(given))) {
    throw new AppError('VALIDATION_FAILED', 'Pilihan tidak sah', call.correlationId);
  }
  const { tenantId, companyId, storefrontId } = call.site;
  // Pengunjung baru: tahan sebelum memakai koneksi database.
  if (given === null && input.reduceOnly !== true) {
    call.throttle(some(choice) ? 'grant' : 'refuse');
  }
  const work = async (tx: PoolClient): Promise<RecordedConsent> => {
    let current: OpenRecord | undefined;
    if (given !== null) {
      // Dua tab dapat menyimpan bersamaan; kunci baris tidak cukup karena baris berlakunya berganti.
      await lockSubject(tx, storefrontId, given, 'EXCLUSIVE');
      current = await openRecord(tx, call.site, given);
    }
    if (input.reduceOnly === true && current === undefined) return NOTHING;
    const policy = await currentPolicy(tx, call);
    const fresh =
      input.reduceOnly !== true &&
      policy !== null &&
      input.policyVersion === policy.version &&
      input.noticeHash === policy.hash;
    const withdraws =
      current !== undefined && CONSENT_CATEGORIES.some((k) => current.categories[k] && !choice[k]);

    let next: NewRecord;
    if (fresh) {
      const offered = policy.notice.categories.map((c) => c.key);
      const categories = pick((k) => choice[k] && offered.includes(k));
      next = {
        categories,
        recipients: recipientsFor(categories, policy.active),
        policy_version: policy.version,
        notice_hash: policy.hash,
      };
    } else if (current !== undefined && (withdraws || input.reduceOnly === true)) {
      // Teks lama: hanya boleh mengurangi, dengan penerima dan bukti yang lama.
      next = reduced(current, choice);
    } else {
      // Tidak ada yang ditarik; menolak tidak pernah gagal, juga atas teks lama.
      if (!some(choice)) {
        return current === undefined || given === null ? NOTHING : recorded(given, current);
      }
      throw new AppError(
        'CONFLICT',
        'Pengaturan privasi toko baru berubah; muat ulang pilihannya',
        call.correlationId,
        { reason: 'NOTICE_OUTDATED' },
      );
    }

    if (
      current !== undefined &&
      !current.expired &&
      current.policy_version === next.policy_version &&
      current.notice_hash === next.notice_hash &&
      CONSENT_CATEGORIES.every((k) => current.categories[k] === next.categories[k])
    ) {
      return recorded(given as string, current);
    }
    if (current === undefined && given !== null && !some(next.categories)) return NOTHING;
    if (given !== null) {
      const granted = next.categories;
      const adds = CONSENT_CATEGORIES.some((k) => granted[k] && current?.categories[k] !== true);
      if (adds || !withdraws) {
        try {
          call.throttle(some(granted) ? 'grant' : 'refuse');
        } catch (error) {
          if (!withdraws || current === undefined) throw error;
          next = reduced(current, choice);
        }
      }
    }

    if (current !== undefined) await closeRecord(tx, current.id);
    if (policy !== null && next.notice_hash === policy.hash) {
      await tx.query(
        `INSERT INTO consent_notices (id, tenant_id, company_id, storefront_id, notice_hash, body)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, company_id, storefront_id, notice_hash) DO NOTHING`,
        [uuidv7(), tenantId, companyId, storefrontId, policy.hash, policy.body],
      );
    }
    // Subjek dari klien hanya dipakai bila memang pernah dibuat server untuk toko ini.
    const subjectRef = current === undefined || given === null ? randomUUID() : given;
    const grantedAt = await insertRecord(tx, call.site, subjectRef, next);
    if (current !== undefined) {
      const { categories: was } = current;
      const { categories: left } = next;
      await eraseSubjectIdentity(
        tx,
        call.site,
        subjectRef,
        pick((k) => was[k] && !left[k]),
      );
    }
    return recorded(subjectRef, { ...next, granted_at: grantedAt });
  };
  try {
    return await withStorefrontWriteContext(call.pool, call.site, call.correlationId, work);
  } catch (error) {
    return mapDatabaseError(error, call.correlationId);
  }
}

/** `storefront.consent.check` — persetujuan yang masih berlaku untuk subjek di toko ini. */
export async function checkConsent(
  call: Omit<ConsentCall, 'environment'>,
  input: { readonly subjectRef: string },
): Promise<{ readonly categories: ConsentChoice | null }> {
  if (typeof input.subjectRef !== 'string' || !isUuid(input.subjectRef)) {
    throw new AppError('VALIDATION_FAILED', 'Subjek tidak sah', call.correlationId);
  }
  return withStorefrontContext(call.pool, call.site, call.correlationId, async (tx) => {
    const { rows } = await tx.query<{ categories: ConsentChoice }>(
      `SELECT categories FROM consent_records
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND subject_ref = $4
          AND withdrawn_at IS NULL AND granted_at > now() - interval '12 months'`,
      [call.site.tenantId, call.site.companyId, call.site.storefrontId, input.subjectRef],
    );
    return { categories: rows[0]?.categories ?? null };
  });
}

/**
 * Tarik semua persetujuan subjek sebuah order (§3.4) [K]: catatannya ditutup dan identitas di semua
 * order subjek itu dikosongkan. `false` bila sudah tidak ada yang berlaku.
 */
export async function withdrawOrderConsent(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string; readonly correlationId: string },
  input: {
    readonly orderId: string;
    readonly attribution: OrderAttribution | null;
    readonly actor: { readonly type: 'CUSTOMER' } | { readonly type: 'USER'; readonly id: string };
    readonly reasonLength?: number;
  },
): Promise<boolean> {
  const { orderId, attribution } = input;
  const subjectRef = attribution?.subjectRef ?? null;
  if (attribution === null || subjectRef === null) return false;
  const site = {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    storefrontId: attribution.storefrontId,
  };
  await lockSubject(tx, site.storefrontId, subjectRef, 'EXCLUSIVE');
  // Dibaca lagi sesudah kunci: penarikan lain mungkin baru selesai.
  const before = (await readOrderAttribution(tx, orderId))?.current;
  if (before === undefined || !some(before)) return false;
  const current = await openRecord(tx, site, subjectRef);
  if (current !== undefined && some(current.categories)) {
    await closeRecord(tx, current.id);
    await insertRecord(tx, site, subjectRef, reduced(current, NOTHING.categories));
  }
  await eraseSubjectIdentity(tx, site, subjectRef, { analytics: true, marketing: true });
  await writeAudit(tx, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorType: input.actor.type,
    actorId: input.actor.type === 'USER' ? input.actor.id : null,
    action: 'analytics.consent.withdrawn',
    resourceType: 'order',
    resourceId: orderId,
    // Alasan teks bebas dapat memuat data pribadi; hanya panjangnya (seperti pencabutan tautan).
    ...(input.reasonLength === undefined ? {} : { after: { reasonLength: input.reasonLength } }),
    correlationId: scope.correlationId,
  });
  return true;
}

/** `analytics.consent.withdrawForOrder` — staf mencatat penarikan atas permintaan customer. */
export function withdrawConsentForOrder(
  call: DomainCall,
  input: { orderId: string; reason: string; idempotencyKey: string },
): Promise<{ readonly orderId: string; readonly withdrawn: boolean }> {
  const { idempotencyKey, ...payload } = input;
  return runMutation(
    call,
    {
      operation: 'analytics.consent.withdrawForOrder',
      permission: 'customer.manage',
      idempotencyKey,
      payload,
      validate: (errors) => {
        checkUuid(errors, 'orderId', input.orderId);
        const r = typeof input.reason === 'string' ? input.reason.trim() : '';
        if (r.length < 3 || r.length > 500) errors.add('reason', '3–500 karakter');
      },
    },
    async (tx, scope) => {
      const orderId = input.orderId.toLowerCase();
      const attribution = await readOrderAttribution(tx, orderId);
      if (attribution === null) throw noConsentRecord(scope.correlationId);
      const withdrawn = await withdrawOrderConsent(tx, scope, {
        orderId,
        attribution,
        actor: { type: 'USER', id: scope.userId },
        reasonLength: input.reason.trim().length,
      });
      return { result: { orderId, withdrawn } };
    },
  );
}

const noConsentRecord = (correlationId: string): AppError =>
  new AppError('NOT_FOUND', 'Pesanan ini tidak punya catatan persetujuan', correlationId);

export interface OrderConsentEvidence {
  readonly atCheckout: ConsentChoice;
  readonly current: ConsentChoice;
  /** Semua pilihan pengunjung itu, terbaru dulu. */
  readonly records: readonly {
    readonly categories: ConsentChoice;
    readonly recipients: readonly string[];
    readonly policyVersion: string;
    readonly grantedAt: string;
    readonly endedAt: string | null;
    readonly noticeHash: string;
    /** Teks yang ditampilkan saat itu. */
    readonly notice: string;
  }[];
}

/** `analytics.consent.forOrder` — bukti persetujuan satu order (§3.3). */
export function getConsentForOrder(
  call: DomainCall,
  input: { readonly orderId: string },
): Promise<OrderConsentEvidence> {
  return runQuery(call, 'analytics.consent.read', async (tx, scope) => {
    const orderId = input.orderId;
    if (typeof orderId !== 'string' || !isUuid(orderId)) throw noConsentRecord(scope.correlationId);
    const a = await readOrderAttribution(tx, orderId);
    if (a === null) throw noConsentRecord(scope.correlationId);
    const { rows } = await tx.query<{
      categories: ConsentChoice;
      recipients: string[];
      policy_version: string;
      granted_at: Date;
      withdrawn_at: Date | null;
      notice_hash: string;
      body: string;
    }>(
      `SELECT r.categories, r.recipients, r.policy_version, r.granted_at, r.withdrawn_at,
              r.notice_hash, n.body
         FROM consent_records r
         JOIN consent_notices n
           ON n.tenant_id = r.tenant_id AND n.company_id = r.company_id
          AND n.storefront_id = r.storefront_id AND n.notice_hash = r.notice_hash
        WHERE r.tenant_id = $1 AND r.company_id = $2 AND r.storefront_id = $3
          AND r.subject_ref = $4
        ORDER BY r.granted_at DESC, r.id DESC LIMIT 100`,
      [scope.tenantId, scope.companyId, a.storefrontId, a.subjectRef],
    );
    return {
      atCheckout: a.atCheckout,
      current: a.current,
      records: rows.map((r) => ({
        categories: r.categories,
        recipients: r.recipients,
        policyVersion: r.policy_version,
        grantedAt: r.granted_at.toISOString(),
        endedAt: r.withdrawn_at?.toISOString() ?? null,
        noticeHash: r.notice_hash,
        notice: r.body,
      })),
    };
  });
}

export interface ConsentSummaryItem {
  readonly storefrontId: string;
  /** Pengunjung yang memilih dalam 30 hari terakhir, menurut pilihan terbarunya. */
  readonly total: number;
  readonly analytics: number;
  readonly marketing: number;
}

/** `analytics.consent.summary`. */
export function getConsentSummary(
  call: DomainCall,
): Promise<{ readonly days: number; readonly items: readonly ConsentSummaryItem[] }> {
  return runQuery(call, 'analytics.consent.read', async (tx, scope) => {
    const { rows } = await tx.query<{
      storefront_id: string;
      total: number;
      analytics: number;
      marketing: number;
    }>(
      `SELECT storefront_id, count(*)::int AS total,
              (count(*) FILTER (WHERE categories @> '{"analytics": true}'))::int AS analytics,
              (count(*) FILTER (WHERE categories @> '{"marketing": true}'))::int AS marketing
         FROM consent_records
        WHERE tenant_id = $1 AND company_id = $2 AND withdrawn_at IS NULL
          AND granted_at > now() - interval '30 days'
        GROUP BY storefront_id`,
      [scope.tenantId, scope.companyId],
    );
    return {
      days: 30,
      items: rows.map((r) => ({
        storefrontId: r.storefront_id,
        total: r.total,
        analytics: r.analytics,
        marketing: r.marketing,
      })),
    };
  });
}
