/**
 * Sumber kunjungan dan persetujuan per order — kontrak R1a `17` §1, §4.3, §5.5 (FR-138).
 *
 * Masukan dari storefront tidak tepercaya: nilai yang tidak sah dibuang, tidak pernah menjadi galat.
 * Yang menentukan persetujuan adalah `consent_records`, bukan cookie [K].
 */
import type { Pool, PoolClient } from 'pg';
import { withTenantContext } from '@solva/db';
import { isUuid, uuidv7 } from '@solva/shared';
import { forEachCompany } from '../jobs/scheduled.js';
import type { CompanyRef, JobReport } from '../jobs/scheduled.js';
import type { StorefrontSite } from '../storefront/sites.js';
import type { ConsentChoice, Destination } from './notice.js';

type Site = Pick<StorefrontSite, 'tenantId' | 'companyId' | 'storefrontId'>;
type Values<K extends string> = Partial<Record<K, string>>;

const SOURCE_COLUMNS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'landing_path',
  'referrer',
] as const;
const ANALYTICS_COLUMNS = ['ga_client_id', 'ga_session_id'] as const;
const MARKETING_COLUMNS = ['gclid', 'fbclid', 'ttclid', 'fbp', 'fbc', 'ttp', 'user_agent'] as const;
type Column =
  | (typeof SOURCE_COLUMNS)[number]
  | (typeof ANALYTICS_COLUMNS)[number]
  | (typeof MARKETING_COLUMNS)[number];

/** Data pencocokan hanya untuk platform yang disebut di persetujuannya. */
const RECIPIENTS: Readonly<Partial<Record<Column, readonly Destination[]>>> = {
  ga_client_id: ['GA4'],
  ga_session_id: ['GA4'],
  gclid: ['GA4'],
  fbclid: ['META'],
  fbp: ['META'],
  fbc: ['META'],
  ttclid: ['TIKTOK'],
  ttp: ['TIKTOK'],
  user_agent: ['META', 'TIKTOK'],
};

// ---------------------------------------------------------------------------
// Penyaring masukan
// ---------------------------------------------------------------------------

const CONTROL_RE = /\p{Cc}/u;
const SEP = '[^0-9A-Za-z]*';
/** Telepon Indonesia dengan pemisah apa pun (§4.3). */
const PHONE_RE = new RegExp(`(?:^|\\D)(?:62|0)${SEP}8(?:${SEP}\\d){7,}`);
const CLICK_RE = /^[A-Za-z0-9._-]{1,500}$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/** Bentuk yang dibaca manusia: `%2540` → `@`, `０８` → `08`. */
function plain(raw: string): string {
  let text = raw;
  for (let i = 0; i < 4 && text.includes('%'); i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(text);
    } catch {
      // Satu urutan rusak tidak boleh menyembunyikan `%40` di sebelahnya.
      next = text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
    if (next === text) break;
    text = next;
  }
  return text.normalize('NFKC');
}

/** Masih ter-encode sesudah `plain`: isinya tidak dapat dipastikan. */
const ENCODED_RE = /%[0-9a-f]{2}/i;
const hasContact = (raw: string): boolean => {
  const text = plain(raw);
  return text.includes('@') || ENCODED_RE.test(text) || PHONE_RE.test(text);
};

/** Teks bebas tanpa email atau nomor telepon [K]. */
function safeText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim();
  if (v === '' || v.length > max || CONTROL_RE.test(v)) return undefined;
  return hasContact(v) ? undefined : v;
}

function safePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > 300) return undefined;
  const path = raw.split(/[?#]/)[0] as string;
  if (safeText(path, 300) === undefined) return undefined;
  // `/pesanan…` dan `/akun/akses/…` dapat memuat token; juga bila ter-encode berlapis [K].
  const text = plain(path).toLowerCase();
  return text.includes('%') || text.includes('pesanan') || text.includes('/akun/akses')
    ? undefined
    : path;
}

const match = (raw: unknown, re: RegExp): string | undefined =>
  typeof raw === 'string' ? re.exec(raw)?.[1] : undefined;

const record = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};

/**
 * Bentuk dari storefront: `{ subjectRef, attribution, cookies, userAgent }`. `gaPublicId` memilih cookie
 * sesi GA4 milik toko ini.
 */
function parseValues(raw: Record<string, unknown>, gaPublicId: string | null): Values<Column> {
  const a = record(raw['attribution']);
  const c = record(raw['cookies']);
  const click = (v: unknown): string | undefined =>
    // Angka panjang semata mungkin nomor telepon.
    typeof v === 'string' && CLICK_RE.test(v) && !/^\d+$/.test(v) && !hasContact(v) ? v : undefined;
  const clean = (v: string | undefined): string | undefined =>
    v === undefined || hasContact(v) ? undefined : v;
  const session = gaPublicId === null ? undefined : c[`_ga_${gaPublicId.slice(2)}`];
  const agent = raw['userAgent'];
  const out: Partial<Record<Column, string | undefined>> = {
    utm_source: safeText(a['utm_source'], 150),
    utm_medium: safeText(a['utm_medium'], 150),
    utm_campaign: safeText(a['utm_campaign'], 150),
    utm_content: safeText(a['utm_content'], 150),
    utm_term: safeText(a['utm_term'], 150),
    landing_path: safePath(a['path']),
    referrer:
      typeof a['referrer'] === 'string' && HOST_RE.test(a['referrer']) ? a['referrer'] : undefined,
    ga_client_id: match(c['_ga'], /^GA\d\.\d{1,2}\.(\d{1,12}\.\d{1,12})$/),
    // `GS1.1.<sesi>.…` atau `GS2.1.s<sesi>$…`.
    ga_session_id: match(session, /^GS\d\.\d{1,2}\.s?(\d{1,12})(?:[.$].*)?$/),
    gclid: click(a['gclid']),
    fbclid: click(a['fbclid']),
    ttclid: click(a['ttclid']),
    fbp: match(c['_fbp'], /^(fb\.\d\.\d{1,16}\.\d{1,24})$/),
    fbc: clean(match(c['_fbc'], /^(fb\.\d\.\d{1,16}\.[A-Za-z0-9._-]{1,500})$/)),
    ttp: clean(match(c['_ttp'], /^([A-Za-z0-9._-]{1,100})$/)),
    user_agent:
      typeof agent === 'string' && agent !== '' && agent.length <= 1000 && !CONTROL_RE.test(agent)
        ? agent
        : undefined,
  };
  return Object.fromEntries(
    Object.entries(out).filter(([, v]) => v !== undefined),
  ) as Values<Column>;
}

// ---------------------------------------------------------------------------
// Menulis dan mengosongkan
// ---------------------------------------------------------------------------

/** Mengurutkan pilihan, penarikan, dan checkout milik subjek yang sama. */
export async function lockSubject(
  tx: PoolClient,
  storefrontId: string,
  subjectRef: string,
  mode: 'EXCLUSIVE' | 'SHARED',
): Promise<void> {
  // Checkout sudah memegang kunci lain (mis. nomor pesanan), jadi menunggu jauh lebih singkat.
  await tx.query(`SET LOCAL lock_timeout = '${mode === 'SHARED' ? '250ms' : '1s'}'`);
  await tx.query(
    `SELECT pg_advisory_xact_lock${mode === 'SHARED' ? '_shared' : ''}(hashtextextended($1, 0))`,
    [`consent:${storefrontId}:${subjectRef.toLowerCase()}`],
  );
}

async function insertAttribution(
  tx: PoolClient,
  site: Site,
  orderId: string,
  tracking: unknown,
): Promise<void> {
  const { tenantId, companyId, storefrontId } = site;
  const raw = record(tracking);
  const given = raw['subjectRef'];
  let state: ConsentChoice = { analytics: false, marketing: false };
  let recipients: readonly Destination[] = [];
  let values: Values<Column> = {};
  if (typeof given === 'string' && isUuid(given)) {
    // Penarikan yang bersamaan menunggu order ini selesai, lalu ikut mengosongkannya [K].
    await lockSubject(tx, storefrontId, given, 'SHARED');
    const { rows } = await tx.query<{ categories: ConsentChoice; recipients: Destination[] }>(
      `SELECT categories, recipients FROM consent_records
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND subject_ref = $4
          AND withdrawn_at IS NULL AND granted_at > now() - interval '12 months'`,
      [tenantId, companyId, storefrontId, given],
    );
    state = rows[0]?.categories ?? state;
    recipients = rows[0]?.recipients ?? [];
  }
  if (state.analytics || state.marketing) {
    const { rows } = await tx.query<{ public_id: string }>(
      `SELECT public_id FROM analytics_destinations
        WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND destination = 'GA4'`,
      [tenantId, companyId, storefrontId],
    );
    values = parseValues(raw, rows[0]?.public_id ?? null);
  }
  const columns: readonly Column[] = [
    ...(state.analytics || state.marketing ? SOURCE_COLUMNS : []),
    ...(state.analytics ? ANALYTICS_COLUMNS : []),
    ...(state.marketing ? MARKETING_COLUMNS : []),
  ].filter(
    (c) => values[c] !== undefined && (RECIPIENTS[c]?.some((d) => recipients.includes(d)) ?? true),
  );
  const params: unknown[] = [
    uuidv7(),
    tenantId,
    companyId,
    storefrontId,
    orderId,
    JSON.stringify({ analytics: state.analytics, marketing: state.marketing }),
    state.analytics || state.marketing ? given : null,
    ...columns.map((c) => values[c]),
  ];
  await tx.query(
    `INSERT INTO order_attributions (${[
      'id',
      'tenant_id',
      'company_id',
      'storefront_id',
      'order_id',
      'consent_state',
      'subject_ref',
      ...columns,
    ].join(', ')}) VALUES (${params.map((_, i) => `$${String(i + 1)}`).join(', ')})`,
    params,
  );
}

/**
 * Dipanggil checkout di akhir transaksi order. Galat database apa pun hanya membatalkan atribusinya,
 * tidak pernah ordernya (§1) [K].
 */
export async function recordOrderAttribution(
  tx: PoolClient,
  site: Site,
  input: { readonly orderId: string; readonly tracking: unknown; readonly correlationId: string },
): Promise<void> {
  await tx.query('SAVEPOINT order_attribution');
  try {
    await insertAttribution(tx, site, input.orderId, input.tracking);
    await tx.query('RELEASE SAVEPOINT order_attribution');
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT order_attribution');
    // Pesan galat dapat memuat nilainya; cukup kodenya.
    const code = (error as { code?: unknown }).code;
    process.stderr.write(
      `[${input.correlationId}] order attribution: ${typeof code === 'string' ? code : 'Error'}\n`,
    );
  }
}

const clear = (columns: readonly Column[], when: string): string =>
  columns.map((c) => `${c} = CASE WHEN ${when} THEN NULL ELSE ${c} END`).join(', ');

/**
 * Kosongkan identitas di semua order subjek ini untuk kategori yang ditarik (§5.5) [K]. Pemanggil
 * memegang `lockSubject` EXCLUSIVE.
 */
export async function eraseSubjectIdentity(
  tx: PoolClient,
  site: Site,
  subjectRef: string,
  withdrawn: ConsentChoice,
): Promise<void> {
  if (!withdrawn.analytics && !withdrawn.marketing) return;
  // Persetujuan yang masih tersisa di order itu sesudah penarikan ini.
  const analyticsLeft = `(consent_state @> '{"analytics": true}' AND analytics_withdrawn_at IS NULL AND NOT $5)`;
  const marketingLeft = `(consent_state @> '{"marketing": true}' AND marketing_withdrawn_at IS NULL AND NOT $6)`;
  await tx.query(
    `UPDATE order_attributions SET
        analytics_withdrawn_at = CASE WHEN $5 AND consent_state @> '{"analytics": true}'
          THEN coalesce(analytics_withdrawn_at, now()) ELSE analytics_withdrawn_at END,
        marketing_withdrawn_at = CASE WHEN $6 AND consent_state @> '{"marketing": true}'
          THEN coalesce(marketing_withdrawn_at, now()) ELSE marketing_withdrawn_at END,
        ${clear(ANALYTICS_COLUMNS, `NOT ${analyticsLeft}`)},
        ${clear(MARKETING_COLUMNS, `NOT ${marketingLeft}`)},
        ${clear(SOURCE_COLUMNS, `NOT (${analyticsLeft} OR ${marketingLeft})`)}
      WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 AND subject_ref = $4
        AND (($5 AND consent_state @> '{"analytics": true}' AND analytics_withdrawn_at IS NULL)
          OR ($6 AND consent_state @> '{"marketing": true}' AND marketing_withdrawn_at IS NULL))`,
    [
      site.tenantId,
      site.companyId,
      site.storefrontId,
      subjectRef,
      withdrawn.analytics,
      withdrawn.marketing,
    ],
  );
}

// ---------------------------------------------------------------------------
// Membaca
// ---------------------------------------------------------------------------

export interface OrderSource {
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
  readonly utmTerm: string | null;
  readonly landingPath: string | null;
  readonly referrer: string | null;
}

export interface OrderAttribution {
  readonly storefrontId: string;
  readonly subjectRef: string | null;
  /** Pilihan saat checkout. */
  readonly atCheckout: ConsentChoice;
  /** Yang masih berlaku untuk order ini. */
  readonly current: ConsentChoice;
  readonly source: OrderSource;
}

/** `null`: order manual, order lama, atau atribusinya gagal ditulis. */
export async function readOrderAttribution(
  tx: PoolClient,
  orderId: string,
): Promise<OrderAttribution | null> {
  const { rows } = await tx.query<
    Record<(typeof SOURCE_COLUMNS)[number], string | null> & {
      storefront_id: string;
      subject_ref: string | null;
      consent_state: ConsentChoice;
      analytics: boolean;
      marketing: boolean;
    }
  >(
    `SELECT storefront_id, subject_ref, consent_state, ${SOURCE_COLUMNS.join(', ')},
            consent_state @> '{"analytics": true}' AND analytics_withdrawn_at IS NULL AS analytics,
            consent_state @> '{"marketing": true}' AND marketing_withdrawn_at IS NULL AS marketing
       FROM order_attributions
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND order_id = $1`,
    [orderId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return {
    storefrontId: r.storefront_id,
    subjectRef: r.subject_ref,
    atCheckout: r.consent_state,
    current: { analytics: r.analytics, marketing: r.marketing },
    source: {
      utmSource: r.utm_source,
      utmMedium: r.utm_medium,
      utmCampaign: r.utm_campaign,
      utmContent: r.utm_content,
      utmTerm: r.utm_term,
      landingPath: r.landing_path,
      referrer: r.referrer,
    },
  };
}

/** Ringkasan untuk halaman pesanan; `null` bila tidak pernah ada persetujuan. */
export type OrderConsentState = 'GRANTED' | 'WITHDRAWN' | null;

export function orderConsentState(a: OrderAttribution | null): OrderConsentState {
  if (a === null || (!a.atCheckout.analytics && !a.atCheckout.marketing)) return null;
  return a.current.analytics || a.current.marketing ? 'GRANTED' : 'WITHDRAWN';
}

// ---------------------------------------------------------------------------
// Pengiriman server dan penghapusan 180 hari
// ---------------------------------------------------------------------------

export interface OrderIdentity {
  readonly gaClientId: string | null;
  readonly gaSessionId: string | null;
  readonly userAgent: string | null;
  readonly fbclid: string | null;
  readonly fbp: string | null;
  readonly fbc: string | null;
  readonly ttclid: string | null;
  readonly ttp: string | null;
  readonly recordedAt: Date;
}

/** Hanya untuk dikirim ke platform; tidak pernah keluar lewat API. */
export async function readOrderIdentity(
  tx: PoolClient,
  orderId: string,
): Promise<OrderIdentity | null> {
  const { rows } = await tx.query<OrderIdentity>(
    `SELECT ga_client_id AS "gaClientId", ga_session_id AS "gaSessionId",
            user_agent AS "userAgent", fbclid, fbp, fbc, ttclid, ttp, created_at AS "recordedAt"
       FROM order_attributions
      WHERE company_id = nullif(current_setting('app.company_id', true), '')::uuid
        AND order_id = $1`,
    [orderId],
  );
  return rows[0] ?? null;
}

export const IDENTITY_RETENTION_DAYS = 180;
const IDENTITY_COLUMNS = [...ANALYTICS_COLUMNS, ...MARKETING_COLUMNS];

/** Job harian (§5.5): UTM, path, dan host perujuk tetap. */
export function runIdentityErasureJob(
  pool: Pool,
  options: { readonly onError?: (company: CompanyRef, error: unknown) => void } = {},
): Promise<JobReport> {
  return forEachCompany(
    pool,
    async (c) => {
      let erased = 0;
      for (;;) {
        const n = await withTenantContext(pool, c, async (tx) => {
          const res = await tx.query(
            `UPDATE order_attributions SET ${IDENTITY_COLUMNS.map((k) => `${k} = NULL`).join(', ')}
              WHERE id IN (
                SELECT id FROM order_attributions
                 WHERE tenant_id = $1 AND company_id = $2
                   AND created_at < now() - make_interval(days => $3)
                   AND num_nonnulls(${IDENTITY_COLUMNS.join(', ')}) > 0
                 LIMIT 1000 FOR UPDATE SKIP LOCKED)`,
            [c.tenantId, c.companyId, IDENTITY_RETENTION_DAYS],
          );
          return res.rowCount ?? 0;
        });
        erased += n;
        if (n < 1000) return erased;
      }
    },
    options.onError,
  );
}
