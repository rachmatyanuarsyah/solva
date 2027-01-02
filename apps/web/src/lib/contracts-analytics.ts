/** Bentuk `analytics.*` yang dipakai SCR-035 (kontrak R1a `17` §2, §6). */
export const ANALYTICS_PROCEDURES = {
  get: 'analytics.settings.get',
  update: 'analytics.settings.update',
  testSend: 'analytics.settings.testSend',
  deliveries: 'analytics.delivery.list',
  retryDeliveries: 'analytics.delivery.retry',
  serverModule: 'analytics.serverModule.set',
  consentSummary: 'analytics.consent.summary',
  consentForOrder: 'analytics.consent.forOrder',
  consentWithdrawForOrder: 'analytics.consent.withdrawForOrder',
} as const;

export type Destination = 'GA4' | 'META' | 'TIKTOK';

export interface DestinationView {
  readonly destination: Destination;
  readonly publicId: string;
  readonly secretSetAt: string | null;
  readonly secretUsable: boolean;
  readonly testEventCode: string | null;
  readonly browserEnabled: boolean;
  readonly serverEnabled: boolean;
}

export interface AnalyticsStorefront {
  readonly storefrontId: string;
  readonly name: string;
  readonly status: string;
  readonly privacyPolicyUrl: string | null;
  readonly privacyPageUrl?: string | null;
  readonly updatedAt: string | null;
  readonly destinations: readonly DestinationView[];
  readonly otherEnvironment: readonly Destination[];
}

export interface AnalyticsSettings {
  readonly environment: string;
  readonly secretsAvailable: boolean;
  readonly serverModuleActive: boolean;
  readonly storefronts: readonly AnalyticsStorefront[];
}

export interface ConsentSummary {
  readonly days: number;
  readonly items: readonly {
    readonly storefrontId: string;
    readonly total: number;
    readonly analytics: number;
    readonly marketing: number;
  }[];
}

export const DESTINATION_FORM: readonly {
  readonly key: Destination;
  readonly label: string;
  readonly idLabel: string;
  readonly idHint: string;
  readonly secretLabel: string;
}[] = [
  {
    key: 'GA4',
    label: 'Google Analytics 4',
    idLabel: 'Measurement ID',
    idHint: 'Diawali G-, dari Data Streams di Google Analytics.',
    secretLabel: 'API secret',
  },
  {
    key: 'META',
    label: 'Meta (Facebook dan Instagram)',
    idLabel: 'Pixel ID',
    idHint: 'Angka saja, dari Events Manager.',
    secretLabel: 'Access token Conversions API',
  },
  {
    key: 'TIKTOK',
    label: 'TikTok',
    idLabel: 'Pixel Code',
    idHint: 'Huruf besar dan angka, dari TikTok Events Manager.',
    secretLabel: 'Access token Events API',
  },
];

export interface DestinationDraft {
  readonly publicId: string;
  readonly secret: string;
  readonly clearSecret: boolean;
  readonly testEventCode: string;
  readonly browserEnabled: boolean;
  readonly serverEnabled: boolean;
}

export const draftOf = (saved: DestinationView | undefined): DestinationDraft => ({
  publicId: saved?.publicId ?? '',
  secret: '',
  clearSecret: false,
  testEventCode: saved?.testEventCode ?? '',
  browserEnabled: saved?.browserEnabled ?? false,
  serverEnabled: saved?.serverEnabled ?? false,
});

/** Tujuan yang tidak pernah diisi tidak dikirim; yang diisi sebagian dikirim supaya divalidasi. */
export function destinationInputs(
  saved: readonly DestinationView[],
  drafts: Readonly<Record<Destination, DestinationDraft>>,
): readonly Record<string, unknown>[] {
  return DESTINATION_FORM.flatMap(({ key }) => {
    const d = drafts[key];
    const untouched =
      !saved.some((s) => s.destination === key) &&
      JSON.stringify(d) === JSON.stringify(draftOf(undefined));
    if (untouched) return [];
    const secret = d.secret.trim();
    const code = d.testEventCode.trim();
    return [
      {
        destination: key,
        publicId: d.publicId.trim(),
        testEventCode: code === '' ? null : code,
        browserEnabled: d.browserEnabled,
        serverEnabled: d.serverEnabled,
        ...(secret === '' ? {} : { secret }),
        ...(d.clearSecret && secret === '' ? { clearSecret: true } : {}),
      },
    ];
  });
}

export const ENVIRONMENT_LABELS: Readonly<Record<string, string>> = {
  production: 'production',
  staging: 'staging',
  development: 'development',
  test: 'uji',
};

/** `3 dari 12 (25%)`. */
export const share = (n: number, total: number): string =>
  total === 0
    ? 'Belum ada'
    : `${n.toLocaleString('id-ID')} dari ${total.toLocaleString('id-ID')} (${String(Math.round((n / total) * 100))}%)`;

/** Sumber kunjungan di detail pesanan (`17` §4.3). */
export interface OrderSource {
  readonly utmSource: string | null;
  readonly utmMedium: string | null;
  readonly utmCampaign: string | null;
  readonly utmContent: string | null;
  readonly utmTerm: string | null;
  readonly landingPath: string | null;
  readonly referrer: string | null;
}

export function sourceRows(s: OrderSource): readonly (readonly [string, string])[] {
  const rows: readonly (readonly [string, string | null])[] = [
    ['Sumber (utm_source)', s.utmSource],
    ['Media (utm_medium)', s.utmMedium],
    ['Kampanye (utm_campaign)', s.utmCampaign],
    ['Konten (utm_content)', s.utmContent],
    ['Kata kunci (utm_term)', s.utmTerm],
    ['Situs perujuk', s.referrer],
    ['Halaman pertama', s.landingPath],
  ];
  return rows.flatMap(([label, value]) => (value === null ? [] : [[label, value] as const]));
}

interface ConsentChoice {
  readonly analytics: boolean;
  readonly marketing: boolean;
}

export interface OrderConsentEvidence {
  readonly atCheckout: ConsentChoice;
  readonly current: ConsentChoice;
  readonly records: readonly {
    readonly categories: ConsentChoice;
    readonly recipients: readonly string[];
    readonly policyVersion: string;
    readonly grantedAt: string;
    readonly endedAt: string | null;
    readonly noticeHash: string;
    readonly notice: string;
  }[];
}

export function choiceText(c: ConsentChoice): string {
  const yes = [c.analytics ? 'Analytics' : '', c.marketing ? 'Pemasaran' : ''].filter(
    (x) => x !== '',
  );
  return yes.length === 0 ? 'menolak semua' : `menyetujui ${yes.join(' dan ')}`;
}

/** Teks bukti disimpan sebagai JSON persis seperti yang di-hash; tampilkan per paragraf. */
export function noticeText(body: string): readonly string[] {
  try {
    const n = JSON.parse(body) as {
      title: string;
      intro: string;
      necessary: { label: string; purpose: string };
      categories: readonly { label: string; purpose: string; recipients: readonly string[] }[];
      change: string;
      privacyPolicyUrl: string;
    };
    return [
      n.title,
      n.intro,
      `${n.necessary.label}: ${n.necessary.purpose}`,
      ...n.categories.map((c) => `${c.label}: ${c.purpose} Penerima: ${c.recipients.join(', ')}.`),
      n.change,
      `Kebijakan privasi: ${n.privacyPolicyUrl}`,
    ];
  } catch {
    return [body];
  }
}

/** Pengiriman dari server (`17` §5, §6). */
export interface AnalyticsDeliveries {
  readonly days: number;
  readonly destinations: readonly {
    readonly storefrontId: string;
    readonly destination: Destination;
    readonly sent: number;
    readonly pending: number;
    readonly failed: number;
    readonly skipped: Readonly<Record<string, number>>;
    readonly problem: 'TOKEN_REJECTED' | 'SECRET_UNUSABLE' | null;
    readonly pausedUntil: string | null;
  }[];
  readonly failures: readonly {
    readonly id: string;
    readonly storefrontId: string;
    readonly destination: Destination;
    readonly event: 'purchase' | 'refund';
    readonly orderId: string;
    readonly orderNumber: string;
    readonly error: string;
    readonly failedAt: string;
  }[];
}

export interface TestSendResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly findings: readonly string[];
}

const SKIP_LABELS: Readonly<Record<string, string>> = {
  NO_CONSENT: 'tidak disetujui customer',
  WITHDRAWN: 'persetujuan ditarik',
  NO_IDENTIFIER: 'tanpa pengenal kunjungan',
  EXPIRED: 'melewati batas waktu platform',
  NOT_APPLICABLE: 'tidak perlu dikirim',
  DISABLED: 'pengiriman dimatikan',
  WRONG_ENVIRONMENT: 'lingkungan lain',
};

/** `12: 10 tidak disetujui customer, 2 persetujuan ditarik`. */
export function skippedText(skipped: Readonly<Record<string, number>>): string {
  const rows = Object.entries(skipped)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  if (rows.length === 0) return '0';
  const total = rows.reduce((sum, [, n]) => sum + n, 0);
  return `${total.toLocaleString('id-ID')}: ${rows
    .map(([reason, n]) => `${n.toLocaleString('id-ID')} ${SKIP_LABELS[reason] ?? reason}`)
    .join(', ')}`;
}

/** Penjelasan kode galat pengiriman; kodenya tetap disebut untuk pengelola sistem. */
export function deliveryErrorText(code: string): string {
  const text = ((): string => {
    if (code === 'MAYBE_RECEIVED')
      return 'Mungkin sudah diterima Google. Periksa di GA4 sebelum mengulang, supaya tidak tercatat dua kali';
    if (code === 'TIMEOUT') return 'Platform tidak menjawab';
    if (code === 'NETWORK') return 'Platform tidak dapat dihubungi';
    if (code === 'NO_CONFIRMATION') return 'Platform tidak memastikan penerimaannya';
    if (code === 'SECRET_UNUSABLE') return 'Token tidak dapat dibaca; isi ulang';
    if (code === 'NO_DOMAIN') return 'Toko belum punya domain aktif';
    if (code === 'VALIDATION') return 'Google menemukan kesalahan isi';
    if (code === 'META_100_33')
      return 'Pixel ID tidak ditemukan atau token tidak berhak mengirim ke sana; periksa keduanya';
    if (/^(META_(10|102|104|190|200|294)|TIKTOK_(40001|4010[2456])|HTTP_40[13])$/.test(code))
      return 'Token ditolak platform; isi ulang';
    if (/^HTTP_(408|429|5\d\d)$/.test(code)) return 'Platform sedang bermasalah';
    return 'Ditolak platform';
  })();
  return `${text} (${code}).`;
}
