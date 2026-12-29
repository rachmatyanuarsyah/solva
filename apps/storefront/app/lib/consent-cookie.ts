/**
 * Cookie pilihan privasi (kontrak R1a `17` §3.3). HttpOnly dan ditulis server storefront: cookie dari
 * JavaScript dibatasi sebagian browser menjadi 7 hari. Isinya bukan bukti; buktinya di
 * `consent_records`.
 */
export const CONSENT_COOKIE = 'solva_consent';
export const CONSENT_MAX_AGE = 365 * 24 * 3600;

export interface Choice {
  readonly analytics: boolean;
  readonly marketing: boolean;
}

export const NO_CHOICE: Choice = { analytics: false, marketing: false };
export const granted = (c: Choice): boolean => c.analytics || c.marketing;

export interface ConsentCookie {
  /** `null`: penolakan yang tidak tercatat. */
  readonly subjectRef: string | null;
  readonly policyVersion: string;
  readonly choice: Choice;
  /** Detik epoch. */
  readonly grantedAt: number;
  /** Penarikan yang belum sampai ke API; tidak ada yang dilacak sampai tercatat. */
  readonly pending: boolean;
}

const COOKIE_RE =
  /^1~([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|-)~(\d{1,6}\.\d{1,9})~([01])([01])~(\d{1,12})~([p-])$/;

export function encodeConsent(c: ConsentCookie): string {
  const bit = (b: boolean): string => (b ? '1' : '0');
  return [
    '1',
    c.subjectRef ?? '-',
    c.policyVersion,
    bit(c.choice.analytics) + bit(c.choice.marketing),
    String(c.grantedAt),
    c.pending ? 'p' : '-',
  ].join('~');
}

export function decodeConsent(raw: string | null, nowSeconds: number): ConsentCookie | null {
  const m = raw === null ? null : COOKIE_RE.exec(raw);
  if (m === null) return null;
  const grantedAt = Number(m[5]);
  // Tanggal masa depan (jam klien tidak dipakai, jadi hanya mungkin dari cookie yang diubah).
  if (nowSeconds - grantedAt > CONSENT_MAX_AGE || grantedAt > nowSeconds + 300) return null;
  return {
    subjectRef: m[1] === '-' ? null : (m[1] as string),
    policyVersion: m[2] as string,
    choice: { analytics: m[3] === '1', marketing: m[4] === '1' },
    grantedAt,
    pending: m[6] === 'p',
  };
}

export function parseChoice(raw: unknown): Choice | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { analytics, marketing } = raw as Record<string, unknown>;
  if (typeof analytics !== 'boolean' || typeof marketing !== 'boolean') return null;
  return { analytics, marketing };
}
