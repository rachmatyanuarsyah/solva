/**
 * Rute `/privasi/*` storefront (kontrak R1a `17` §3, §4.1, §6). Di luar `/api/`, karena Caddy menjawab
 * 404 untuk `/api/*` di domain toko selain `storefront.*`.
 *
 *   GET  /privasi/pengaturan  id publik, teks banner, dan pilihan pengunjung ini
 *   POST /privasi/consent     catat pilihan, tulis cookie
 *   POST /privasi/atribusi    perbarui sumber kunjungan pengunjung yang sudah setuju
 *   GET  /privasi/tag         bingkai terisolasi untuk Pixel Meta dan TikTok
 */
import type { ApiResult, StorefrontApi } from '../app/lib/api.server.js';
import {
  ATTRIBUTION_COOKIE,
  ATTRIBUTION_MAX_AGE,
  decodeAttribution,
  encodeAttribution,
  isTouch,
  CLICK_KEYS,
  restrictAttribution,
  sanitizeAttribution,
  type Attribution,
} from '../app/lib/attribution.js';
import { clearCookie, readCookie, setCookie } from '../app/lib/cookies.js';
import {
  CONSENT_COOKIE,
  CONSENT_MAX_AGE,
  NO_CHOICE,
  decodeConsent,
  encodeConsent,
  granted,
  parseChoice,
  type Choice,
  type ConsentCookie,
} from '../app/lib/consent-cookie.js';
import { TAG_FRAME_CSP, TAG_FRAME_HTML } from './tag-frame.js';

const SETTINGS_MEMO_MS = 30_000;
const SETTINGS_MEMO_MAX = 1000;
const MAX_BODY_BYTES = 8192;
const VERSION_RE = /^\d{1,6}\.\d{1,9}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

type Settings =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly policyVersion: string;
      readonly noticeHash: string;
      readonly notice: unknown;
      readonly tags: unknown;
    };

interface Recorded {
  readonly subjectRef: string | null;
  readonly categories: Choice;
  readonly policyVersion: string | null;
  readonly grantedAt: string | null;
}

export interface PrivacyRequest {
  readonly request: Request;
  readonly url: URL;
  readonly host: string;
  /** Origin publik toko ini (skema + host + port). */
  readonly origin: string;
  readonly secure: boolean;
  readonly forwardedFor: string | undefined;
}

function json(status: number, body: unknown, cookies: readonly string[] = []): Response {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
  });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(JSON.stringify(body), { status, headers });
}

export function createPrivacyRoutes(opts: {
  readonly api: StorefrontApi;
  readonly now: () => number;
  readonly readCapped: (request: Request, max: number) => Promise<string | null>;
}): (r: PrivacyRequest) => Promise<Response> {
  const memo = new Map<string, { at: number; value: Settings }>();
  const nowSeconds = (): number => Math.floor(opts.now() / 1000);

  async function call<T>(
    r: PrivacyRequest,
    procedure: string,
    input: unknown,
  ): Promise<ApiResult<T>> {
    try {
      return await opts.api.call<T>(
        r.host,
        procedure,
        input,
        r.forwardedFor === undefined ? {} : { forwardedFor: r.forwardedFor },
      );
    } catch {
      return { ok: false, status: 502, code: 'BAD_GATEWAY' };
    }
  }

  async function settingsOf(r: PrivacyRequest): Promise<Settings | null> {
    const hit = memo.get(r.host);
    if (hit !== undefined && opts.now() - hit.at < SETTINGS_MEMO_MS) return hit.value;
    const res = await call<Settings>(r, 'consent.settings', {});
    if (!res.ok) return null;
    memo.delete(r.host);
    if (memo.size >= SETTINGS_MEMO_MAX) memo.delete(memo.keys().next().value as string);
    memo.set(r.host, { at: opts.now(), value: res.data });
    return res.data;
  }

  const consentOf = (r: PrivacyRequest): ConsentCookie | null =>
    decodeConsent(readCookie(r.request, CONSENT_COOKIE), nowSeconds());

  const consentCookie = (r: PrivacyRequest, c: ConsentCookie): string =>
    setCookie(CONSENT_COOKIE, encodeConsent(c), {
      maxAgeSeconds: Math.max(1, c.grantedAt + CONSENT_MAX_AGE - nowSeconds()),
      secure: r.secure,
    });

  /** Sentuhan terakhir bukan langsung; kunjungan langsung hanya mengisi yang kosong. */
  function attributionCookie(r: PrivacyRequest, landing: unknown, choice: Choice): string[] {
    const raw = readCookie(r.request, ATTRIBUTION_COOKIE);
    const old = decodeAttribution(raw);
    const fresh = sanitizeAttribution(landing);
    const pick: Attribution = isTouch(fresh) || Object.keys(old).length === 0 ? fresh : old;
    const value = encodeAttribution(restrictAttribution(pick, choice));
    if (value === null) {
      return raw === null ? [] : [clearCookie(ATTRIBUTION_COOKIE, r.secure)];
    }
    return [
      setCookie(ATTRIBUTION_COOKIE, value, {
        maxAgeSeconds: ATTRIBUTION_MAX_AGE,
        secure: r.secure,
      }),
    ];
  }

  async function body(r: PrivacyRequest): Promise<Record<string, unknown> | Response> {
    if (r.request.method !== 'POST') return json(405, { code: 'METHOD_NOT_ALLOWED' });
    if (r.request.headers.get('origin') !== r.origin) return json(403, { code: 'FORBIDDEN' });
    if (!(r.request.headers.get('content-type') ?? '').startsWith('application/json')) {
      return json(415, { code: 'UNSUPPORTED_MEDIA_TYPE' });
    }
    const raw = await opts.readCapped(r.request, MAX_BODY_BYTES);
    if (raw === null) return json(413, { code: 'PAYLOAD_TOO_LARGE' });
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>;
    } catch {
      // jatuh ke 400
    }
    return json(400, { code: 'BAD_REQUEST' });
  }

  /**
   * Pilihan yang berlaku selalu dari `consent_records`, bukan cookie: penarikan dari perangkat lain
   * atau oleh staf menghentikan browser ini juga, dan cookie karangan tidak berarti apa-apa [K].
   */
  async function show(r: PrivacyRequest): Promise<Response> {
    if (r.request.method !== 'GET') return json(405, { code: 'METHOD_NOT_ALLOWED' });
    const settings = await settingsOf(r);
    if (settings === null) return json(502, { code: 'BAD_GATEWAY' });
    const c = consentOf(r);
    const stale = (name: string): boolean => readCookie(r.request, name) !== null;
    const forget = [CONSENT_COOKIE, ATTRIBUTION_COOKIE]
      .filter(stale)
      .map((name) => clearCookie(name, r.secure));
    // Persetujuan di cookie ini tidak berlaku lagi: browser memberi tahu tab lain [K].
    const lost = c !== null && granted(c.choice);
    if (!settings.enabled) return json(200, { enabled: false, reduced: lost }, forget);
    const base = { ...settings, choice: null, pending: null, clicks: {} };
    if (c === null) return json(200, base, forget);
    if (c.pending) return json(200, { ...base, pending: c.choice });
    if (!granted(c.choice)) {
      return json(200, {
        ...base,
        choice: c.policyVersion === settings.policyVersion ? c.choice : null,
      });
    }
    if (c.subjectRef === null) return json(200, base, forget);
    const res = await call<{ categories: Choice | null }>(r, 'consent.check', {
      subjectRef: c.subjectRef,
    });
    // Tidak dapat dipastikan = tidak dilacak, dan pengunjung tidak ditanya lagi.
    if (!res.ok) return json(502, { code: 'BAD_GATEWAY' });
    const actual = res.data.categories;
    if (actual === null) return json(200, { ...base, reduced: lost }, forget);
    const changed =
      actual.analytics !== c.choice.analytics || actual.marketing !== c.choice.marketing;
    const cookies = changed
      ? [consentCookie(r, { ...c, choice: actual }), ...attributionCookie(r, null, actual)]
      : [];
    const reduced =
      (c.choice.analytics && !actual.analytics) || (c.choice.marketing && !actual.marketing);
    if (c.policyVersion !== settings.policyVersion) return json(200, { ...base, reduced }, cookies);
    const saved = decodeAttribution(readCookie(r.request, ATTRIBUTION_COOKIE));
    return json(
      200,
      {
        ...base,
        choice: actual,
        reduced,
        // Pixel hanya melihat alamat bingkainya, jadi click ID halaman pertama dikembalikan.
        clicks: actual.marketing
          ? Object.fromEntries(
              Object.entries(saved).filter(([k]) => CLICK_KEYS.includes(k as never)),
            )
          : {},
      },
      cookies,
    );
  }

  async function record(r: PrivacyRequest): Promise<Response> {
    const input = await body(r);
    if (input instanceof Response) return input;
    const choice = parseChoice(input['categories']);
    const { policyVersion, noticeHash } = input;
    if (
      choice === null ||
      typeof policyVersion !== 'string' ||
      !VERSION_RE.test(policyVersion) ||
      typeof noticeHash !== 'string' ||
      !HASH_RE.test(noticeHash)
    ) {
      return json(400, { code: 'BAD_REQUEST' });
    }
    const old = consentOf(r);
    const res = await call<Recorded>(r, 'consent.record', {
      subjectRef: old?.subjectRef ?? null,
      categories: choice,
      policyVersion,
      noticeHash,
      ...(input['retry'] === true ? { reduceOnly: true } : {}),
    });
    if (!res.ok && res.details?.['reason'] === 'NOTICE_OUTDATED') memo.delete(r.host);
    if (res.ok) {
      const saved = res.data;
      const grantedAt =
        saved.grantedAt === null ? nowSeconds() : Math.floor(Date.parse(saved.grantedAt) / 1000);
      return json(200, { choice: saved.categories }, [
        consentCookie(r, {
          subjectRef: saved.subjectRef,
          policyVersion: saved.policyVersion ?? policyVersion,
          choice: saved.categories,
          grantedAt,
          pending: false,
        }),
        ...attributionCookie(r, input['landing'], saved.categories),
      ]);
    }
    if (res.code === 'RATE_LIMITED' && !granted(choice)) {
      // Menolak selalu berlaku di browser; hanya tidak tercatat (§3.3).
      return json(200, { choice: NO_CHOICE }, [
        consentCookie(r, {
          subjectRef: null,
          policyVersion,
          choice: NO_CHOICE,
          grantedAt: nowSeconds(),
          pending: false,
        }),
        ...attributionCookie(r, null, NO_CHOICE),
      ]);
    }
    if (res.status < 500) {
      return json(res.status, { code: res.code, reason: res.details?.['reason'] ?? null });
    }
    // API tidak dapat dihubungi. Persetujuan baru tidak berlaku; penarikan berlaku dan diulang (§3.4).
    const left: Choice = {
      analytics: choice.analytics && old?.choice.analytics === true,
      marketing: choice.marketing && old?.choice.marketing === true,
    };
    const reduces =
      old !== null &&
      (left.analytics !== old.choice.analytics || left.marketing !== old.choice.marketing);
    if (!reduces) return json(502, { code: 'BAD_GATEWAY' });
    return json(502, { code: 'PENDING' }, [
      consentCookie(r, { ...old, choice: left, pending: true }),
      ...attributionCookie(r, null, left),
    ]);
  }

  async function attribute(r: PrivacyRequest): Promise<Response> {
    const input = await body(r);
    if (input instanceof Response) return input;
    const c = consentOf(r);
    if (c === null || c.pending || c.subjectRef === null || !granted(c.choice)) {
      return json(200, { saved: false });
    }
    if (!isTouch(sanitizeAttribution(input['landing']))) return json(200, { saved: false });
    const res = await call<{ categories: Choice | null }>(r, 'consent.check', {
      subjectRef: c.subjectRef,
    });
    if (!res.ok) return json(res.status, { code: res.code });
    const choice = res.data.categories ?? NO_CHOICE;
    return json(200, { saved: granted(choice) }, attributionCookie(r, input['landing'], choice));
  }

  return async (r) => {
    switch (r.url.pathname) {
      case '/privasi/pengaturan':
        return show(r);
      case '/privasi/consent':
        return record(r);
      case '/privasi/atribusi':
        return attribute(r);
      case '/privasi/tag':
        return new Response(TAG_FRAME_HTML, {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': TAG_FRAME_CSP,
            'cache-control': 'public, max-age=300',
            'referrer-policy': 'no-referrer',
            'x-robots-tag': 'noindex',
          },
        });
      default:
        return json(404, { code: 'NOT_FOUND' });
    }
  };
}
