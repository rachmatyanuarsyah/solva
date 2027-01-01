/**
 * Domain toko (SCR-005) — salinan kontrak R1a `19` dan
 * `packages/domain/src/storefront/domains.ts`; web tidak mengimpor paket domain.
 */
export const DOMAIN_PROCEDURES = {
  storefronts: 'storeDomain.storefronts',
  list: 'storeDomain.list',
  add: 'storeDomain.add',
  verify: 'storeDomain.verify',
  setPrimary: 'storeDomain.setPrimary',
  remove: 'storeDomain.remove',
} as const;

export interface DomainStorefront {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

export type DomainStatus = 'PENDING_VERIFICATION' | 'VERIFIED' | 'ACTIVE' | 'FAILED' | 'DISABLED';

export type DomainFailureReason =
  'TXT_MISSING' | 'TXT_MISMATCH' | 'NOT_POINTED' | 'IN_USE' | 'TLS_FAILED';

export interface DnsRecord {
  readonly type: 'TXT' | 'CNAME' | 'A';
  readonly name: string;
  readonly value: string;
}

export interface StorefrontDomain {
  readonly id: string;
  readonly storefrontId: string;
  readonly domain: string;
  readonly domainType: 'PLATFORM_SUBDOMAIN' | 'CUSTOM';
  readonly status: DomainStatus;
  readonly isPrimary: boolean;
  readonly failureReason: DomainFailureReason | null;
  readonly lastCheckedAt: string | null;
  readonly dnsRecords: readonly DnsRecord[];
}

export const DOMAIN_STATUS: Record<
  DomainStatus,
  { readonly label: string; readonly tone: 'success' | 'warning' | 'danger' | 'neutral' }
> = {
  PENDING_VERIFICATION: { label: 'Menunggu verifikasi DNS', tone: 'warning' },
  VERIFIED: { label: 'Terverifikasi, menunggu sertifikat', tone: 'warning' },
  ACTIVE: { label: 'Aktif', tone: 'success' },
  FAILED: { label: 'Verifikasi gagal', tone: 'danger' },
  DISABLED: { label: 'Dinonaktifkan', tone: 'danger' },
};

export const DOMAIN_FAILURE: Record<DomainFailureReason, string> = {
  TXT_MISSING: 'Record TXT belum ditemukan. Perubahan DNS bisa perlu beberapa jam.',
  TXT_MISMATCH: 'Record TXT ditemukan, tetapi nilainya berbeda.',
  NOT_POINTED:
    'Domain belum mengarah ke platform. Periksa record CNAME atau A, dan hapus record A atau AAAA lain.',
  IN_USE: 'Domain ini belum dapat dipakai. Hubungi pengelola platform.',
  TLS_FAILED: 'Sertifikat belum dapat dibuat. Dicoba lagi otomatis paling cepat 1 jam.',
};

/** "Periksa sekarang": domain custom yang belum terbukti (`19` §3.1). */
export function canVerify(d: StorefrontDomain): boolean {
  return (
    d.domainType === 'CUSTOM' &&
    (d.status === 'PENDING_VERIFICATION' || d.status === 'FAILED' || d.status === 'DISABLED')
  );
}

export function canSetPrimary(d: StorefrontDomain): boolean {
  return d.status === 'ACTIVE' && !d.isPrimary;
}

/** Dampak ganti domain utama yang wajib diberitahukan sebelum konfirmasi (`19` §5). */
export const PRIMARY_IMPACT: readonly string[] = [
  'Alamat lain toko ini dialihkan ke domain utama, termasuk tautan di email lama.',
  'Pembeli harus masuk lagi.',
  'Keranjang tamu menjadi kosong.',
  'Persetujuan cookie ditanyakan lagi.',
];
