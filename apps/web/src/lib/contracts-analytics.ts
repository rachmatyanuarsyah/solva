/** Bentuk `analytics.*` yang dipakai SCR-035 (kontrak R1a `17` §2, §6). */
export const ANALYTICS_PROCEDURES = {
  get: 'analytics.settings.get',
  update: 'analytics.settings.update',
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
