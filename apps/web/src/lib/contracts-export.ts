/** Bentuk `export.*` yang dipakai SCR-033 tab Ekspor data (kontrak R1a `16` §5, §6). */
export const EXPORT_PROCEDURES = {
  options: 'export.options',
  list: 'export.list',
  request: 'export.request',
  downloadUrl: 'export.downloadUrl',
} as const;

export interface ExportOption {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly personal: boolean;
  readonly allowed: boolean;
}

export interface ExportJob {
  readonly id: string;
  readonly status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';
  readonly datasets: readonly { readonly key: string; readonly label: string }[];
  readonly requestedByName: string;
  readonly mine: boolean;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly expiresAt: string | null;
  readonly sizeBytes: number | null;
  readonly rowCount: number | null;
  readonly errorCode: string | null;
}

export const isActive = (j: ExportJob): boolean => j.status === 'QUEUED' || j.status === 'RUNNING';

export const EXPORT_STATUS: Readonly<
  Record<
    ExportJob['status'],
    { readonly label: string; readonly tone: 'neutral' | 'info' | 'success' | 'danger' }
  >
> = {
  QUEUED: { label: 'Menunggu', tone: 'info' },
  RUNNING: { label: 'Dikerjakan', tone: 'info' },
  READY: { label: 'Siap diunduh', tone: 'success' },
  FAILED: { label: 'Gagal', tone: 'danger' },
  EXPIRED: { label: 'Kedaluwarsa', tone: 'neutral' },
};

const FAILURES: Readonly<Record<string, string>> = {
  PERMISSION_REVOKED: 'Akses pemohon ke data ini sudah berubah. Pilih ulang jenis datanya.',
  TOO_LARGE: 'Berkas lebih dari 2 GB. Pilih lebih sedikit jenis data.',
  TIMEOUT: 'Datanya terlalu banyak untuk sekali ekspor. Pilih lebih sedikit jenis data.',
  STORAGE_NOT_CONFIGURED: 'Penyimpanan berkas belum dikonfigurasi. Hubungi pengelola sistem.',
};

export const failureText = (code: string | null): string =>
  FAILURES[code ?? ''] ?? 'Sudah dicoba tiga kali dan tetap gagal. Coba lagi nanti.';

/** `1536000` → `1,5 MB`. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i += 1;
  }
  return `${new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 }).format(n)} ${units[i] as string}`;
}

/** Sisa waktu berkas, dibulatkan ke bawah supaya tidak menjanjikan lebih. */
export function timeLeft(expiresAt: string, now: number): string {
  const minutes = Math.floor((Date.parse(expiresAt) - now) / 60_000);
  if (minutes < 1) return 'kurang dari 1 menit lagi';
  if (minutes < 60) return `${String(minutes)} menit lagi`;
  return `${String(Math.floor(minutes / 60))} jam lagi`;
}
