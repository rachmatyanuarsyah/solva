/** Bentuk `analytics.*` yang dipakai SCR-035 (kontrak R1a `17` §2, §6). */
export const ANALYTICS_PROCEDURES = {
  get: 'analytics.settings.get',
  update: 'analytics.settings.update',
  serverModule: 'analytics.serverModule.set',
  consentSummary: 'analytics.consent.summary',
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
