/**
 * Pengaturan tujuan analytics per storefront — kontrak R1a `17` §2, §6 (FR-139, FR-140, SCR-035).
 *
 * Secret hanya masuk: tidak pernah dikembalikan, diaudit, atau dicatat di hasil idempotency [K].
 */
import { createHmac } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AppError, uuidv7 } from '@solva/shared';
import type { DeploymentEnv } from '../accounting/policy.js';
import { auditStaff } from '../audit/audit.js';
import {
  NEXT_VERSION,
  checkInstant,
  checkUuid,
  runMutation,
  runQuery,
} from '../catalog/mutation.js';
import type { CompanyScope, DomainCall, FieldErrors } from '../catalog/mutation.js';
import { listModules, setModuleState } from '../registry/modules.js';
import { listCompanyStorefronts, getStorefrontMailInfo } from '../storefront/sites.js';
import { findPublishedRoleSlug } from '../cms/public.js';
import { DESTINATIONS } from './notice.js';
import type { Destination } from './notice.js';
import {
  openIntegrationSecret,
  parseIntegrationSecretKey,
  sealIntegrationSecret,
} from './secret.js';

export const ANALYTICS_SERVER_MODULE = 'analytics.server_side';

export interface AnalyticsConfig {
  /** Baris tujuan dari lingkungan lain diabaikan (`17` §2.2 [K]). */
  readonly environment: DeploymentEnv;
  readonly secretKey?: Buffer;
}

/** `DEPLOYMENT_ENV` sudah divalidasi `readPolicyGateConfig`; di production ia wajib. */
export function readAnalyticsConfig(
  env: Readonly<Record<string, string | undefined>>,
  environment: DeploymentEnv | null,
): AnalyticsConfig {
  const secretKey = parseIntegrationSecretKey(env['INTEGRATION_SECRET_KEY']);
  return {
    environment: environment ?? 'development',
    ...(secretKey === undefined ? {} : { secretKey }),
  };
}

export interface AnalyticsCall extends DomainCall {
  readonly analytics: AnalyticsConfig;
}

export interface DestinationRow {
  id: string;
  storefront_id: string;
  destination: Destination;
  public_id: string;
  secret_ciphertext: Buffer | null;
  secret_nonce: Buffer;
  secret_auth_tag: Buffer;
  secret_key_version: number;
  secret_set_at: Date | null;
  test_event_code: string | null;
  environment: DeploymentEnv;
  browser_enabled: boolean;
  server_enabled: boolean;
}

export const DESTINATION_COLUMNS = `id, storefront_id, destination, public_id, secret_ciphertext,
  secret_nonce, secret_auth_tag, secret_key_version, secret_set_at, test_event_code, environment, browser_enabled, server_enabled`;

/** Token tersimpan; `null` bila kosong atau tidak dapat dibuka dengan kunci saat ini. */
export function destinationSecret(
  scope: { readonly tenantId: string; readonly companyId: string },
  key: Buffer | undefined,
  d: DestinationRow,
): string | null {
  if (key === undefined || d.secret_ciphertext === null) return null;
  return openIntegrationSecret(
    key,
    {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      storefrontId: d.storefront_id,
      destination: d.destination,
    },
    {
      ciphertext: d.secret_ciphertext,
      nonce: d.secret_nonce,
      authTag: d.secret_auth_tag,
      keyVersion: d.secret_key_version,
    },
  );
}

const secretUsable = (scope: CompanyScope, key: Buffer | undefined, d: DestinationRow): boolean =>
  destinationSecret(scope, key, d) !== null;

/** Modul `analytics.server_side` aktif untuk company konteks. */
export async function serverModuleActive(
  tx: PoolClient,
  scope: { readonly tenantId: string; readonly companyId: string },
): Promise<boolean> {
  const modules = await listModules(tx, scope);
  return modules.some((m) => m.key === ANALYTICS_SERVER_MODULE && m.state === 'ACTIVE');
}

export interface AnalyticsDestinationView {
  readonly destination: Destination;
  readonly publicId: string;
  /** Hanya keberadaan dan tanggalnya. */
  readonly secretSetAt: string | null;
  /** `false`: kunci server hilang atau berganti, jadi token harus diisi ulang. */
  readonly secretUsable: boolean;
  readonly testEventCode: string | null;
  readonly browserEnabled: boolean;
  readonly serverEnabled: boolean;
}

export interface AnalyticsStorefrontView {
  readonly storefrontId: string;
  readonly name: string;
  readonly status: string;
  readonly privacyPolicyUrl: string | null;
  /** Alamat halaman kebijakan privasi terbit di toko itu, untuk ditawarkan (kontrak `20` §3). */
  readonly privacyPageUrl: string | null;
  readonly updatedAt: string | null;
  readonly destinations: readonly AnalyticsDestinationView[];
  /** Tujuan yang tersimpan oleh lingkungan lain, jadi harus diisi ulang di sini. */
  readonly otherEnvironment: readonly Destination[];
}

export interface AnalyticsSettingsView {
  readonly environment: DeploymentEnv;
  /** `false`: `INTEGRATION_SECRET_KEY` kosong, jadi token tidak dapat disimpan. */
  readonly secretsAvailable: boolean;
  readonly serverModuleActive: boolean;
  readonly storefronts: readonly AnalyticsStorefrontView[];
}

/** `analytics.settings.get`. */
export function getAnalyticsSettings(call: AnalyticsCall): Promise<AnalyticsSettingsView> {
  const { environment, secretKey } = call.analytics;
  return runQuery(call, 'analytics.read', async (tx, scope) => {
    const storefronts = (await listCompanyStorefronts(tx)).filter((s) => s.kind === 'PUBLIC');
    const { rows: settings } = await tx.query<{
      storefront_id: string;
      privacy_policy_url: string;
      updated_at: Date;
    }>(
      `SELECT storefront_id, privacy_policy_url, updated_at FROM analytics_settings
        WHERE tenant_id = $1 AND company_id = $2`,
      [scope.tenantId, scope.companyId],
    );
    const { rows: destinations } = await tx.query<DestinationRow>(
      `SELECT ${DESTINATION_COLUMNS} FROM analytics_destinations
        WHERE tenant_id = $1 AND company_id = $2 ORDER BY destination`,
      [scope.tenantId, scope.companyId],
    );
    const privacyPages = new Map<string, string>();
    for (const s of storefronts) {
      const slug = await findPublishedRoleSlug(tx, s.id, 'PRIVACY');
      const host = slug === null ? null : (await getStorefrontMailInfo(tx, s.id))?.host;
      if (host) privacyPages.set(s.id, `https://${host}/halaman/${String(slug)}`);
    }
    return {
      environment,
      secretsAvailable: secretKey !== undefined,
      serverModuleActive: await serverModuleActive(tx, scope),
      storefronts: storefronts.map((s) => {
        const saved = settings.find((r) => r.storefront_id === s.id);
        const mine = destinations.filter((d) => d.storefront_id === s.id);
        return {
          storefrontId: s.id,
          name: s.name,
          status: s.status,
          privacyPolicyUrl: saved?.privacy_policy_url ?? null,
          privacyPageUrl: privacyPages.get(s.id) ?? null,
          updatedAt: saved?.updated_at.toISOString() ?? null,
          destinations: mine
            .filter((d) => d.environment === environment)
            .map((d) => ({
              destination: d.destination,
              publicId: d.public_id,
              secretSetAt: d.secret_set_at?.toISOString() ?? null,
              secretUsable: secretUsable(scope, secretKey, d),
              testEventCode: d.test_event_code,
              browserEnabled: d.browser_enabled,
              serverEnabled: d.server_enabled,
            })),
          otherEnvironment: mine
            .filter((d) => d.environment !== environment)
            .map((d) => d.destination),
        };
      }),
    };
  });
}

export interface DestinationInput {
  readonly destination: Destination;
  readonly publicId: string;
  /** Kosong = tidak diubah. */
  readonly secret?: string;
  readonly clearSecret?: boolean;
  readonly testEventCode?: string | null;
  readonly browserEnabled: boolean;
  readonly serverEnabled: boolean;
}

export interface UpdateAnalyticsSettingsInput {
  readonly storefrontId: string;
  readonly privacyPolicyUrl: string;
  /** `updatedAt` yang dilihat pengguna; `null` bila belum pernah disimpan. */
  readonly expectedUpdatedAt: string | null;
  /** Hanya tujuan yang disebut yang berubah. */
  readonly destinations: readonly DestinationInput[];
  readonly idempotencyKey: string;
}

const PUBLIC_ID: Readonly<Record<Destination, { re: RegExp; hint: string }>> = {
  GA4: { re: /^G-[A-Z0-9]{4,20}$/, hint: 'Measurement ID, mis. G-ABC1234567' },
  META: { re: /^[0-9]{5,20}$/, hint: 'Pixel ID, angka saja' },
  TIKTOK: { re: /^[A-Z0-9]{10,40}$/, hint: 'Pixel Code, huruf besar dan angka' },
};
const SECRET_RE = /^[\x21-\x7e]{8,1024}$/;
const TEST_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** URL `https` tanpa kredensial; bentuk ternormalisasi, atau `null`. */
export function normalizePolicyUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim().length > 500) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  if (!url.hostname.includes('.')) return null;
  return url.href.length <= 500 ? url.href : null;
}

function validate(e: FieldErrors, i: UpdateAnalyticsSettingsInput, config: AnalyticsConfig): void {
  checkUuid(e, 'storefrontId', i.storefrontId);
  if (normalizePolicyUrl(i.privacyPolicyUrl) === null)
    e.add('privacyPolicyUrl', 'Alamat lengkap halaman kebijakan privasi, diawali https://');
  if (i.expectedUpdatedAt !== null) checkInstant(e, 'expectedUpdatedAt', i.expectedUpdatedAt);
  if (!Array.isArray(i.destinations) || i.destinations.length > DESTINATIONS.length) {
    e.add('destinations', 'Daftar tujuan tidak sah');
    return;
  }
  const seen = new Set<string>();
  for (const d of i.destinations as readonly unknown[]) {
    if (typeof d !== 'object' || d === null) {
      e.add('destinations', 'Daftar tujuan tidak sah');
      continue;
    }
    const x = d as DestinationInput;
    if (!DESTINATIONS.includes(x.destination) || seen.has(x.destination)) {
      e.add('destinations', 'Tujuan tidak dikenal atau berulang');
      continue;
    }
    seen.add(x.destination);
    const at = (field: string): string => `destinations.${x.destination}.${field}`;
    const id = PUBLIC_ID[x.destination];
    if (typeof x.publicId !== 'string' || !id.re.test(x.publicId)) e.add(at('publicId'), id.hint);
    if (x.secret !== undefined && (typeof x.secret !== 'string' || !SECRET_RE.test(x.secret)))
      e.add(at('secret'), 'Minimal 8 karakter, tanpa spasi');
    if (x.clearSecret !== undefined && typeof x.clearSecret !== 'boolean')
      e.add(at('secret'), 'Pilihan hapus tidak sah');
    if (x.clearSecret === true && x.secret !== undefined)
      e.add(at('secret'), 'Isi token baru atau hapus, bukan keduanya');
    if (typeof x.browserEnabled !== 'boolean') e.add(at('browserEnabled'), 'Pilihan tidak sah');
    if (typeof x.serverEnabled !== 'boolean') e.add(at('serverEnabled'), 'Pilihan tidak sah');
    const code = x.testEventCode ?? null;
    if (x.destination === 'GA4' || config.environment === 'production') {
      if (code !== null) e.add(at('testEventCode'), 'Kode uji tidak dipakai di sini');
    } else if (code !== null && (typeof code !== 'string' || !TEST_CODE_RE.test(code))) {
      e.add(at('testEventCode'), 'Kode uji hanya huruf, angka, - dan _');
    } else if (code === null && (x.browserEnabled || x.serverEnabled)) {
      e.add(at('testEventCode'), 'Wajib di luar production, supaya data uji tidak tercampur');
    }
  }
}

const isActive = (
  d: Pick<DestinationRow, 'environment' | 'browser_enabled' | 'server_enabled'>,
  environment: DeploymentEnv,
): boolean => d.environment === environment && (d.browser_enabled || d.server_enabled);

interface SavedDestination {
  readonly active: boolean;
  /** Tujuan ini baru menjadi penerima data. */
  readonly added: boolean;
}

async function saveDestination(
  tx: PoolClient,
  scope: CompanyScope,
  config: AnalyticsConfig,
  storefrontId: string,
  old: DestinationRow | undefined,
  d: DestinationInput,
): Promise<SavedDestination> {
  const { environment } = config;
  const field = (name: string): string => `destinations.${d.destination}.${name}`;
  const reject = (name: string, message: string): never => {
    throw new AppError('VALIDATION_FAILED', 'Input tidak lolos validasi', scope.correlationId, {
      fieldErrors: { [field(name)]: [message] },
    });
  };
  // Token milik id dan lingkungan tertentu: bila salah satunya berganti, token lama dibuang [K].
  const sameAccount =
    old !== undefined && old.environment === environment && old.public_id === d.publicId;
  const keeps = sameAccount && old.secret_set_at !== null && d.clearSecret !== true;
  if (d.serverEnabled && d.secret === undefined && !keeps) {
    reject('secret', 'Isi token untuk mengirim dari server');
  }
  if (d.secret !== undefined && config.secretKey === undefined) {
    throw new AppError(
      'INTEGRATION_NOT_CONFIGURED',
      'Kunci enkripsi server belum dipasang, jadi token belum dapat disimpan',
      scope.correlationId,
    );
  }
  const code = d.testEventCode ?? null;
  const changed = [
    ...(sameAccount ? [] : ['publicId']),
    ...(d.secret !== undefined || (old !== undefined && old.secret_set_at !== null && !keeps)
      ? ['secret']
      : []),
    ...(code === (old?.test_event_code ?? null) ? [] : ['testEventCode']),
    ...(d.browserEnabled === (old?.browser_enabled ?? false) ? [] : ['browserEnabled']),
    ...(d.serverEnabled === (old?.server_enabled ?? false) ? [] : ['serverEnabled']),
  ];
  const active = d.browserEnabled || d.serverEnabled;
  const wasActive = old !== undefined && isActive(old, environment);
  if (changed.length === 0) return { active, added: false };

  const sealed =
    d.secret === undefined || config.secretKey === undefined
      ? null
      : sealIntegrationSecret(
          config.secretKey,
          {
            tenantId: scope.tenantId,
            companyId: scope.companyId,
            storefrontId,
            destination: d.destination,
          },
          d.secret,
        );
  // UPDATE terpisah, bukan ON CONFLICT: CHECK diperiksa pada baris usulan, yang tanpa token lama.
  const values = [
    d.publicId,
    code,
    environment,
    d.browserEnabled,
    d.serverEnabled,
    sealed?.ciphertext ?? null,
    sealed?.nonce ?? null,
    sealed?.authTag ?? null,
    sealed?.keyVersion ?? null,
  ];
  const id = old?.id ?? uuidv7();
  if (old === undefined) {
    await tx.query(
      `INSERT INTO analytics_destinations (public_id, test_event_code, environment,
          browser_enabled, server_enabled, secret_ciphertext, secret_nonce, secret_auth_tag,
          secret_key_version, secret_set_at, id, tenant_id, company_id, storefront_id,
          destination, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
          CASE WHEN $6::bytea IS NOT NULL THEN clock_timestamp() END, $10, $11, $12, $13, $14, $15)`,
      [...values, id, scope.tenantId, scope.companyId, storefrontId, d.destination, scope.userId],
    );
  } else {
    const keepOld = keeps && sealed === null;
    await tx.query(
      `UPDATE analytics_destinations
          SET public_id = $1, test_event_code = $2, environment = $3, browser_enabled = $4,
              server_enabled = $5,
              secret_ciphertext = CASE WHEN $11 THEN secret_ciphertext ELSE $6 END,
              secret_nonce = CASE WHEN $11 THEN secret_nonce ELSE $7 END,
              secret_auth_tag = CASE WHEN $11 THEN secret_auth_tag ELSE $8 END,
              secret_key_version = CASE WHEN $11 THEN secret_key_version ELSE $9 END,
              secret_set_at = CASE WHEN $11 THEN secret_set_at
                                   WHEN $6::bytea IS NOT NULL THEN clock_timestamp() END,
              -- Kesehatan tetap berlaku selama akun dan tokennya sama.
              consecutive_failures = CASE WHEN $11 THEN consecutive_failures ELSE 0 END,
              paused_until = CASE WHEN $11 THEN paused_until END,
              problem = CASE WHEN $11 THEN problem END,
              updated_at = clock_timestamp()
        WHERE id = $10`,
      [...values, id, keepOld],
    );
  }
  await auditStaff(
    tx,
    scope,
    'analytics.destination.updated',
    { type: 'analytics_destination', id },
    {
      after: {
        destination: d.destination,
        changed,
        browserEnabled: d.browserEnabled,
        serverEnabled: d.serverEnabled,
      },
    },
  );
  return { active, added: active && !wasActive };
}

/** `analytics.settings.update` — satu storefront sekali simpan. */
export function updateAnalyticsSettings(
  call: AnalyticsCall,
  input: UpdateAnalyticsSettingsInput,
): Promise<{ readonly updatedAt: string }> {
  const { idempotencyKey, ...rest } = input;
  // Hash permintaan disimpan 24 jam; token pendek tidak boleh dapat ditebak darinya.
  const { secretKey } = call.analytics;
  const payload = {
    ...rest,
    destinations: Array.isArray(rest.destinations)
      ? rest.destinations.map((d) =>
          typeof d?.secret === 'string' && secretKey !== undefined
            ? { ...d, secret: createHmac('sha256', secretKey).update(d.secret).digest('hex') }
            : d,
        )
      : rest.destinations,
  };
  return runMutation(
    call,
    {
      operation: 'analytics.settings.update',
      permission: 'storefront.manage',
      idempotencyKey,
      payload,
      validate: (e) => validate(e, input, call.analytics),
    },
    async (tx, scope) => {
      const url = normalizePolicyUrl(input.privacyPolicyUrl) as string;
      const storefront = (await listCompanyStorefronts(tx)).find(
        (s) => s.id === input.storefrontId && s.kind === 'PUBLIC',
      );
      if (storefront === undefined)
        throw new AppError('NOT_FOUND', 'Toko tidak ditemukan', scope.correlationId);

      const newId = uuidv7();
      await tx.query(
        `INSERT INTO analytics_settings (id, tenant_id, company_id, storefront_id,
            privacy_policy_url, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (tenant_id, company_id, storefront_id) DO NOTHING`,
        [newId, scope.tenantId, scope.companyId, storefront.id, url, scope.userId],
      );
      const { rows } = await tx.query<{ id: string; privacy_policy_url: string; updated_at: Date }>(
        `SELECT id, privacy_policy_url, updated_at FROM analytics_settings
          WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3 FOR UPDATE`,
        [scope.tenantId, scope.companyId, storefront.id],
      );
      const current = rows[0];
      if (current === undefined)
        throw new AppError('INTERNAL_ERROR', 'Terjadi kesalahan', scope.correlationId);
      const created = current.id === newId;
      const seen = created ? null : current.updated_at.getTime();
      const expected =
        input.expectedUpdatedAt === null ? null : Date.parse(input.expectedUpdatedAt);
      if (seen !== expected) {
        throw new AppError(
          'CONFLICT',
          'Pengaturan ini sudah berubah sejak Anda membukanya; muat ulang dulu',
          scope.correlationId,
          { reason: 'STALE_VERSION' },
        );
      }

      const { rows: olds } = await tx.query<DestinationRow>(
        `SELECT ${DESTINATION_COLUMNS} FROM analytics_destinations
          WHERE tenant_id = $1 AND company_id = $2 AND storefront_id = $3`,
        [scope.tenantId, scope.companyId, storefront.id],
      );
      let added = false;
      for (const d of input.destinations) {
        const old = olds.find((o) => o.destination === d.destination);
        const saved = await saveDestination(tx, scope, call.analytics, storefront.id, old, d);
        added ||= saved.added;
      }
      const urlChanged = !created && current.privacy_policy_url !== url;
      if (created || urlChanged) {
        await auditStaff(
          tx,
          scope,
          'analytics.settings.updated',
          { type: 'analytics_settings', id: current.id },
          { after: { changed: ['privacyPolicyUrl'] } },
        );
      }
      const { rows: after } = await tx.query<{ updated_at: Date }>(
        `UPDATE analytics_settings
            SET privacy_policy_url = $2, policy_version = policy_version + $3,
                updated_at = ${NEXT_VERSION}
          WHERE id = $1 RETURNING updated_at`,
        [current.id, url, urlChanged || (added && !created) ? 1 : 0],
      );
      return { result: { updatedAt: (after[0]?.updated_at as Date).toISOString() } };
    },
  );
}

/** `analytics.serverModule.set` — hanya pemegang `module.manage` (`17` §2.1, DEC-R1A-129). */
export function setAnalyticsServerModule(
  call: AnalyticsCall,
  input: { readonly active: boolean; readonly idempotencyKey: string },
): Promise<{ readonly active: boolean }> {
  return runMutation(
    call,
    {
      operation: 'analytics.serverModule.set',
      permission: 'module.manage',
      idempotencyKey: input.idempotencyKey,
      payload: { active: input.active },
      validate: (e) => {
        if (typeof input.active !== 'boolean') e.add('active', 'Pilihan tidak sah');
      },
    },
    async (tx, scope) => {
      if (input.active) {
        const { rows } = await tx.query<DestinationRow>(
          `SELECT ${DESTINATION_COLUMNS} FROM analytics_destinations
            WHERE tenant_id = $1 AND company_id = $2 AND environment = $3`,
          [scope.tenantId, scope.companyId, call.analytics.environment],
        );
        if (!rows.some((d) => secretUsable(scope, call.analytics.secretKey, d))) {
          throw new AppError(
            'INTEGRATION_NOT_CONFIGURED',
            'Isi token minimal satu tujuan sebelum mengaktifkan pengiriman dari server',
            scope.correlationId,
          );
        }
      }
      const { state } = await setModuleState(tx, {
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        moduleKey: ANALYTICS_SERVER_MODULE,
        state: input.active ? 'ACTIVE' : 'DISABLED',
        updatedBy: scope.userId,
        correlationId: scope.correlationId,
      });
      await auditStaff(
        tx,
        scope,
        'analytics.server_module.changed',
        { type: 'company', id: scope.companyId },
        { after: { status: state } },
      );
      return { result: { active: input.active } };
    },
  );
}
