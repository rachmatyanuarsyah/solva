/**
 * Consent pengunjung — kontrak R1a `17` §3 (FR-139).
 *
 * Klien hanya mengirim pilihan. Subjek, penerima, dan teks buktinya selalu dari server [K].
 */
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { AppError, isUuid, uuidv7 } from '@solva/shared';
import type { DeploymentEnv } from '../accounting/policy.js';
import { runQuery } from '../catalog/mutation.js';
import type { DomainCall } from '../catalog/mutation.js';
import {
  withStorefrontContext,
  withStorefrontWriteContext,
  type StorefrontSite,
} from '../storefront/sites.js';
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
}

const recorded = (
  subjectRef: string,
  r: Omit<OpenRecord, 'id' | 'recipients'>,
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

function parseChoice(raw: unknown): ConsentChoice | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (CONSENT_CATEGORIES.some((k) => typeof c[k] !== 'boolean')) return null;
  return pick((k) => c[k] === true);
}

/**
 * `storefront.consent.record`.
 *
 * `throttle` dipanggil sesudah diketahui jenisnya: penarikan tidak pernah dibatasi (§3.3), dan
 * tetap berlaku walau halaman menampilkan teks lama.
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
  return withStorefrontWriteContext(call.pool, call.site, call.correlationId, async (tx) => {
    let current: OpenRecord | undefined;
    if (given !== null) {
      // Dua tab dapat menyimpan bersamaan; kunci baris tidak cukup karena baris berlakunya berganti.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `consent:${storefrontId}:${given.toLowerCase()}`,
      ]);
      const { rows } = await tx.query<OpenRecord>(
        `SELECT id, categories, recipients, policy_version, notice_hash, granted_at
           FROM consent_records
          WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND subject_ref = $4
            AND withdrawn_at IS NULL`,
        [tenantId, companyId, storefrontId, given],
      );
      current = rows[0];
    }
    const policy = await currentPolicy(tx, call);
    const fresh =
      policy !== null && input.policyVersion === policy.version && input.noticeHash === policy.hash;
    const withdraws =
      current !== undefined && CONSENT_CATEGORIES.some((k) => current.categories[k] && !choice[k]);

    let next: Omit<OpenRecord, 'id' | 'granted_at'>;
    if (fresh) {
      const offered = policy.notice.categories.map((c) => c.key);
      const categories = pick((k) => choice[k] && offered.includes(k));
      next = {
        categories,
        recipients: recipientsFor(categories, policy.active),
        policy_version: policy.version,
        notice_hash: policy.hash,
      };
    } else if (withdraws && current !== undefined) {
      // Teks lama: hanya boleh mengurangi, dengan penerima dan bukti yang lama.
      const old = current;
      const categories = pick((k) => old.categories[k] && choice[k]);
      next = { ...old, categories, recipients: recipientsFor(categories, old.recipients) };
    } else {
      if (given !== null && !some(choice)) {
        // Tidak ada yang ditarik; menolak tidak pernah gagal.
        return current === undefined ? NOTHING : recorded(given, current);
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
      current.policy_version === next.policy_version &&
      current.notice_hash === next.notice_hash &&
      CONSENT_CATEGORIES.every((k) => current.categories[k] === next.categories[k])
    ) {
      return recorded(given as string, current);
    }
    if (current === undefined && given !== null && !some(next.categories)) return NOTHING;
    if (!withdraws) call.throttle(some(next.categories) ? 'grant' : 'refuse');

    if (current !== undefined) {
      await tx.query(
        `UPDATE consent_records SET withdrawn_at = greatest(clock_timestamp(), granted_at)
          WHERE id = $1`,
        [current.id],
      );
    }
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
    const { rows } = await tx.query<{ granted_at: Date }>(
      `INSERT INTO consent_records (id, tenant_id, company_id, storefront_id, subject_ref,
          categories, recipients, policy_version, notice_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING granted_at`,
      [
        uuidv7(),
        tenantId,
        companyId,
        storefrontId,
        subjectRef,
        JSON.stringify(next.categories),
        next.recipients,
        next.policy_version,
        next.notice_hash,
      ],
    );
    return recorded(subjectRef, { ...next, granted_at: rows[0]?.granted_at as Date });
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
