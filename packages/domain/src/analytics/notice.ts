/**
 * Teks banner consent — kontrak R1a `17` §3.2, §3.3 (FR-139).
 *
 * Teks berasal dari Solva, bukan tenant. Ubah teksnya → naikkan `NOTICE_TEXT_VERSION`, supaya
 * pengunjung ditanya lagi (diuji lewat hash).
 */
import { createHash } from 'node:crypto';

export const DESTINATIONS = ['GA4', 'META', 'TIKTOK'] as const;
export type Destination = (typeof DESTINATIONS)[number];
export const CONSENT_CATEGORIES = ['analytics', 'marketing'] as const;
export type ConsentCategory = (typeof CONSENT_CATEGORIES)[number];
export type ConsentChoice = Readonly<Record<ConsentCategory, boolean>>;

export const NOTICE_TEXT_VERSION = 1;

/** GA4 juga menerima sinyal iklan Google, yang mengikuti kategori Pemasaran (§3.5). */
const CATEGORY_DESTINATIONS: Readonly<Record<ConsentCategory, readonly Destination[]>> = {
  analytics: ['GA4'],
  marketing: ['GA4', 'META', 'TIKTOK'],
};

const RECIPIENT_LABELS: Readonly<
  Record<ConsentCategory, Readonly<Partial<Record<Destination, string>>>>
> = {
  analytics: { GA4: 'Google Analytics' },
  marketing: { GA4: 'Google Ads', META: 'Meta (Facebook dan Instagram)', TIKTOK: 'TikTok' },
};

const CATEGORY_TEXT: Readonly<Record<ConsentCategory, { label: string; purpose: string }>> = {
  analytics: {
    label: 'Analytics',
    purpose:
      'Mengukur kunjungan dan pembelian, supaya toko tahu halaman dan produk mana yang membantu.',
  },
  marketing: {
    label: 'Pemasaran',
    purpose: 'Mengukur hasil iklan dan menampilkan iklan yang sesuai.',
  },
};

/** Hanya Meta dan TikTok yang menerima hash kontak (§5.3). */
const CONTACT_TEXT =
  ' Bila Anda memesan, email dan nomor telepon dikirim dalam bentuk kode acak (hash) untuk mencocokkan pesanan dengan iklan.';

export interface ConsentNotice {
  readonly title: string;
  readonly intro: string;
  readonly necessary: { readonly label: string; readonly purpose: string };
  readonly categories: readonly {
    readonly key: ConsentCategory;
    readonly label: string;
    readonly purpose: string;
    readonly recipients: readonly string[];
  }[];
  readonly change: string;
  readonly privacyPolicyUrl: string;
}

export interface BuiltNotice {
  readonly notice: ConsentNotice;
  /** Teks persis yang di-hash dan disimpan sebagai bukti. */
  readonly body: string;
  readonly hash: string;
}

/** Penerima untuk kategori yang disetujui, dari tujuan yang aktif. */
export function recipientsFor(
  choice: ConsentChoice,
  active: readonly Destination[],
): Destination[] {
  return DESTINATIONS.filter(
    (d) =>
      active.includes(d) &&
      CONSENT_CATEGORIES.some((c) => choice[c] && CATEGORY_DESTINATIONS[c].includes(d)),
  );
}

export function buildNotice(active: readonly Destination[], privacyPolicyUrl: string): BuiltNotice {
  const notice: ConsentNotice = {
    title: 'Privasi Anda',
    intro:
      'Toko ini ingin memakai cookie dan data kunjungan untuk tujuan di bawah. Anda bebas menolak; semua fungsi toko tetap berjalan sama.',
    necessary: {
      label: 'Diperlukan',
      purpose: 'Menyimpan keranjang, pesanan, dan pilihan privasi Anda. Selalu aktif.',
    },
    categories: CONSENT_CATEGORIES.flatMap((key) => {
      const recipients = CATEGORY_DESTINATIONS[key]
        .filter((d) => active.includes(d))
        .map((d) => RECIPIENT_LABELS[key][d] as string);
      if (recipients.length === 0) return [];
      const { label, purpose } = CATEGORY_TEXT[key];
      const contact = key === 'marketing' && active.some((d) => d !== 'GA4') ? CONTACT_TEXT : '';
      return [{ key, label, purpose: purpose + contact, recipients }];
    }),
    change:
      'Penerima dapat memproses data di luar Indonesia. Pilihan berlaku 12 bulan dan dapat diubah kapan saja lewat "Pengaturan privasi" di bagian bawah halaman. Data yang sudah terkirim tidak dapat ditarik kembali.',
    privacyPolicyUrl,
  };
  const body = JSON.stringify(notice);
  return { notice, body, hash: createHash('sha256').update(body, 'utf8').digest('hex') };
}
