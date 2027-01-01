/**
 * Template email notifikasi (Bahasa Indonesia) — kontrak R1a `10` §7.1.
 *
 * Template di kode (DEF-R1A-72). Variabel hanya dari data server (snapshot order, payment,
 * storefront); tidak ada input klien. Hasil render deterministik untuk input yang sama,
 * karena `Idempotency-Key` provider menolak isi yang berubah.
 */

export const NOTIFICATION_TEMPLATES = [
  'order_placed',
  'payment_reminder',
  'payment_proof_received',
  'payment_proof_new',
  'payment_confirmed',
  'payment_proof_rejected',
  'order_expired',
  'late_payment_restored',
  'refund_requested',
  'refund_paid',
  'order_shipped',
  'order_delivered',
  'review_sla_breached',
  'expired_ratio_spiked',
  'reconciliation_failed',
  'customer_activate',
  'customer_reset_password',
  'customer_password_changed',
  'domain_check_failed',
  'domain_disabled',
] as const;

export type NotificationTemplate = (typeof NOTIFICATION_TEMPLATES)[number];

export function isNotificationTemplate(value: string): value is NotificationTemplate {
  return (NOTIFICATION_TEMPLATES as readonly string[]).includes(value);
}

export interface TransferAccountView {
  readonly bankName: string;
  readonly accountNumber: string;
  readonly accountHolder: string;
}

export interface TemplateData {
  readonly storefrontName: string;
  readonly orderNumber?: string;
  readonly customerName?: string;
  readonly amountDue?: string;
  readonly totalAmount?: string;
  readonly deadlineAt?: Date | null;
  readonly transferAccounts?: readonly TransferAccountView[];
  readonly rejectReason?: string | null;
  readonly refundAmount?: string | null;
  /** Tanggal transfer refund, `YYYY-MM-DD` zona waktu company (`12` §6). */
  readonly refundTransferredOn?: string;
  /** Tautan `/pesanan/akses/<token>` (`10` §7.2); `null` bila token dicabut/tanpa host. */
  readonly orderLink?: string | null;
  /** Paket yang diberitahukan (`11` §8.8); tanpa alamat dan telepon. */
  readonly shipment?: {
    readonly courier: string;
    readonly trackingNumber: string | null;
    readonly deliveryBasis: string | null;
    /** `YYYY-MM-DD`, zona waktu company. */
    readonly deliveredOn: string | null;
    readonly lines: readonly {
      readonly productName: string;
      readonly skuName: string;
      readonly qty: string;
    }[];
  };
  /**
   * Order manual tanpa halaman pesanan (`10` §7.3): bukti dikirim lewat balasan email atau
   * kontak toko, bukan diunggah customer.
   */
  readonly manualOrder?: boolean;
  /** Order manual dengan reply-to pembuat order (pengguna aktif); `false` → minta hubungi toko. */
  readonly manualCanReply?: boolean;
  /** Tautan `/akun/akses/<token>` (kontrak R1a `18` §3.2). */
  readonly accountLink?: string;
  /** Domain custom yang diberitakan (kontrak R1a `19` §7). */
  readonly domain?: string;
}

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

/** Rupiah penuh dengan titik ribuan; pecahan dibulatkan ke atas seperti tagihan (DEC-R1A-33). */
export function formatRupiah(amount: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (m === null) return amount;
  let whole = BigInt(m[1] as string);
  if ((m[2] ?? '').replace(/0+$/, '') !== '') whole += 1n;
  return `Rp${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`;
}

const MONTHS = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
];

/** Waktu WIB (UTC+7), mis. "24 Desember 2026 pukul 14.05 WIB". */
export function formatDeadline(at: Date): string {
  const d = new Date(at.getTime() + 7 * 3_600_000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] as string} ${String(
    d.getUTCFullYear(),
  )} pukul ${hh}.${mm} WIB`;
}

/** `2026-12-24` → "24 Desember 2026". */
function formatDay(day: string): string {
  const [y = '', m = '', d = ''] = day.split('-');
  return `${String(Number(d))} ${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

/** `2.000000` → `2`; `1.500000` → `1,5`. */
function formatQty(qty: string): string {
  const [whole = '0', fraction = ''] = qty.split('.');
  const rest = fraction.replace(/0+$/, '');
  return rest === '' ? whole : `${whole},${rest}`;
}

function parcelText(s: NonNullable<TemplateData['shipment']>): string {
  return [
    `Kurir: ${s.courier}`,
    ...(s.trackingNumber === null ? [] : [`Nomor resi: ${s.trackingNumber}`]),
    'Isi paket:',
    ...s.lines.map((l) => `- ${l.productName} (${l.skuName}) × ${formatQty(l.qty)}`),
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Satu blok isi: paragraf teks dan tautan opsional. */
type Block = { readonly p: string } | { readonly link: string; readonly label: string };

function build(subject: string, blocks: readonly Block[], footer: string): RenderedEmail {
  const text = [...blocks.map((b) => ('p' in b ? b.p : `${b.label}: ${b.link}`)), '', footer].join(
    '\n\n',
  );
  const html = [
    '<!doctype html><html lang="id"><body style="font-family:sans-serif;line-height:1.5">',
    ...blocks.map((b) =>
      'p' in b
        ? `<p>${escapeHtml(b.p).replace(/\n/g, '<br>')}</p>`
        : `<p><a href="${escapeHtml(b.link)}">${escapeHtml(b.label)}</a></p>`,
    ),
    `<p style="color:#666;font-size:12px">${escapeHtml(footer)}</p>`,
    '</body></html>',
  ].join('');
  return { subject, text, html };
}

function accountsText(accounts: readonly TransferAccountView[]): string {
  if (accounts.length === 0) return 'Rekening tujuan transfer belum tersedia; hubungi toko.';
  return [
    'Transfer ke salah satu rekening berikut:',
    ...accounts.map((a) => `- ${a.bankName} ${a.accountNumber} a.n. ${a.accountHolder}`),
  ].join('\n');
}

function linkBlock(data: TemplateData): Block[] {
  return data.orderLink === undefined || data.orderLink === null
    ? []
    : [{ link: data.orderLink, label: 'Lihat pesanan' }];
}

/** Cara customer order manual mengirim bukti (`10` §7.3): balas email bila ada reply-to. */
function manualProofAction(data: TemplateData, what = 'foto bukti transfer'): string {
  return data.manualCanReply === true
    ? `balas email ini dengan ${what}`
    : `kirim ${what} ke kontak toko`;
}

export function renderNotification(
  template: NotificationTemplate,
  data: TemplateData,
): RenderedEmail {
  const store = data.storefrontName;
  const no = data.orderNumber ?? '';
  const greet = data.customerName ? `Halo ${data.customerName},` : 'Halo,';
  const customerFooter = `Email ini dikirim otomatis oleh ${store} karena ada pesanan atas alamat ini.`;
  const adminFooter = `Notifikasi operasional ${store}.`;
  const due = data.amountDue === undefined ? '' : formatRupiah(data.amountDue);
  const deadline =
    data.deadlineAt === undefined || data.deadlineAt === null
      ? ''
      : formatDeadline(data.deadlineAt);
  const accountFooter = `Email ini dikirim otomatis oleh ${store}.`;
  const ignore = 'Abaikan bila Anda tidak memintanya.';
  const accountBlocks = (p: string, label: string): Block[] => [
    { p: greet },
    { p },
    ...(data.accountLink === undefined ? [] : [{ link: data.accountLink, label }]),
    { p: ignore },
  ];
  switch (template) {
    case 'customer_activate':
      return build(
        `Aktifkan akun ${store}`,
        accountBlocks(
          `Buka tautan berikut untuk membuat password dan mengaktifkan akun Anda di ${store}. Tautan berlaku 24 jam.`,
          'Aktifkan akun',
        ),
        accountFooter,
      );
    case 'customer_reset_password':
      return build(
        `Atur ulang password ${store}`,
        accountBlocks(
          `Buka tautan berikut untuk membuat password baru akun ${store}. Tautan berlaku 60 menit sejak diminta.`,
          'Atur password baru',
        ),
        accountFooter,
      );
    case 'customer_password_changed':
      return build(
        `Password akun ${store} diubah`,
        [
          { p: greet },
          {
            p: `Password akun Anda di ${store} baru saja diubah. Bila bukan Anda yang melakukannya, atur ulang password lewat halaman "Lupa password" di toko.`,
          },
        ],
        accountFooter,
      );
    case 'order_placed':
      return build(
        `Pesanan ${no} diterima — selesaikan pembayaran`,
        [
          { p: greet },
          { p: `Terima kasih, pesanan ${no} di ${store} sudah kami terima.` },
          { p: `Total yang perlu dibayar: ${due}. Batas waktu pembayaran: ${deadline}.` },
          { p: accountsText(data.transferAccounts ?? []) },
          {
            p: data.manualOrder
              ? `Setelah transfer, ${manualProofAction(data)}.`
              : 'Setelah transfer, unggah bukti transfer di halaman pesanan.',
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'payment_reminder':
      return build(
        `Pengingat pembayaran pesanan ${no}`,
        [
          { p: greet },
          {
            p: `Pembayaran pesanan ${no} sebesar ${due} belum kami terima. Batas waktunya ${deadline}; setelah itu pesanan dibatalkan otomatis.`,
          },
          { p: accountsText(data.transferAccounts ?? []) },
          ...(data.manualOrder ? [{ p: `Setelah transfer, ${manualProofAction(data)}.` }] : []),
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'payment_proof_received':
      return build(
        `Bukti transfer pesanan ${no} diterima`,
        [
          { p: greet },
          {
            p: `Bukti transfer untuk pesanan ${no} sudah kami terima dan sedang diperiksa. Kami akan mengabari setelah pembayaran dikonfirmasi.`,
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'payment_confirmed':
      return build(
        `Pembayaran pesanan ${no} dikonfirmasi`,
        [
          { p: greet },
          { p: `Pembayaran pesanan ${no} sudah kami konfirmasi. Pesanan Anda segera diproses.` },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'payment_proof_rejected':
      return build(
        `Bukti transfer pesanan ${no} ditolak`,
        [
          { p: greet },
          {
            p: `Bukti transfer untuk pesanan ${no} tidak dapat kami terima.${
              data.rejectReason ? ` Alasan: ${data.rejectReason}` : ''
            }`,
          },
          {
            p: data.manualOrder
              ? `Silakan ${manualProofAction(data, 'bukti yang benar')}${deadline ? ` sebelum ${deadline}` : ''}.`
              : deadline
                ? `Silakan unggah bukti yang benar sebelum ${deadline}.`
                : 'Silakan unggah bukti yang benar di halaman pesanan.',
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'order_expired':
      return build(
        `Pesanan ${no} dibatalkan karena melewati batas waktu`,
        [
          { p: greet },
          {
            p: `Pesanan ${no} dibatalkan otomatis karena pembayaran belum kami terima sampai batas waktu. Bila Anda sudah transfer, ${data.manualOrder ? manualProofAction(data) : 'unggah bukti di halaman pesanan'}; kami akan memprosesnya.`,
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'late_payment_restored':
      return build(
        `Pesanan ${no} diproses kembali`,
        [
          { p: greet },
          {
            p: `Pembayaran pesanan ${no} yang kami terima setelah batas waktu sudah dikonfirmasi, dan pesanan Anda diproses kembali.`,
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'refund_requested':
      return build(
        `Pengembalian dana pesanan ${no}`,
        [
          { p: greet },
          {
            p: `Kami mencatat pengembalian dana untuk pesanan ${no}${
              data.refundAmount ? ` sebesar ${formatRupiah(data.refundAmount)}` : ''
            }. Tim kami akan menghubungi Anda untuk rekening tujuan pengembalian.`,
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'refund_paid':
      return build(
        `Dana pesanan ${no} sudah dikembalikan`,
        [
          { p: greet },
          {
            p: `Pengembalian dana untuk pesanan ${no}${
              data.refundAmount ? ` sebesar ${formatRupiah(data.refundAmount)}` : ''
            } sudah kami transfer${
              data.refundTransferredOn ? ` pada ${formatDay(data.refundTransferredOn)}` : ''
            } ke rekening yang Anda berikan. Bila dana belum masuk, ${
              data.manualCanReply === true ? 'balas email ini' : `hubungi ${store}`
            }.`,
          },
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'order_shipped':
      return build(
        `Pesanan ${no} dikirim`,
        [
          { p: greet },
          { p: `Paket untuk pesanan ${no} sudah kami serahkan untuk dikirim.` },
          ...(data.shipment === undefined ? [] : [{ p: parcelText(data.shipment) }]),
          ...linkBlock(data),
        ],
        customerFooter,
      );
    case 'order_delivered': {
      const assumed = data.shipment?.deliveryBasis === 'ASSUMED';
      const on = data.shipment?.deliveredOn;
      return build(
        assumed ? `Pesanan ${no} diperkirakan sudah sampai` : `Pesanan ${no} sudah sampai`,
        [
          { p: greet },
          {
            p: assumed
              ? `Menurut perkiraan waktu kirim, paket pesanan ${no} seharusnya sudah Anda terima. Bila belum, ${data.manualCanReply === true ? 'balas email ini' : `segera hubungi ${store}`}.`
              : `Paket pesanan ${no} tercatat sudah diterima${on ? ` pada ${formatDay(on)}` : ''}. Terima kasih sudah berbelanja di ${store}.`,
          },
          ...(data.shipment === undefined ? [] : [{ p: parcelText(data.shipment) }]),
          ...linkBlock(data),
        ],
        customerFooter,
      );
    }
    case 'payment_proof_new':
      return build(
        `Bukti transfer baru: pesanan ${no}`,
        [{ p: `Ada bukti transfer baru untuk pesanan ${no}. Periksa di tab Pembayaran admin.` }],
        adminFooter,
      );
    case 'review_sla_breached':
      return build(
        `Review bukti transfer melewati SLA: pesanan ${no}`,
        [
          {
            p: `Bukti transfer pesanan ${no} belum direview melewati batas SLA. Periksa di tab Pembayaran admin.`,
          },
        ],
        adminFooter,
      );
    case 'expired_ratio_spiked':
      return build(
        'Rasio pesanan kedaluwarsa melonjak',
        [
          {
            // Tanpa nama storefront: delivery tidak menyimpan referensinya (DEF-R1A-81).
            p: 'Jumlah pesanan yang kedaluwarsa di salah satu toko Anda dalam 24 jam terakhir melewati ambang. Periksa daftar pesanan di admin; mungkin ada masalah di instruksi pembayaran atau checkout.',
          },
        ],
        adminFooter,
      );
    case 'reconciliation_failed':
      return build(
        'Pemeriksaan stok dan pembukuan tidak lulus',
        [
          {
            p: 'Pemeriksaan otomatis menemukan selisih, atau tidak dapat diselesaikan. Buka Stok & gudang, lalu tab Rekonsiliasi di admin, untuk melihat barang atau akun yang perlu diperiksa.',
          },
          { p: 'Tidak ada data yang diubah otomatis.' },
        ],
        adminFooter,
      );
    case 'domain_check_failed':
      return build(
        `Pemeriksaan domain ${data.domain ?? ''} gagal`,
        [
          {
            p: `Record DNS domain ${data.domain ?? ''} tidak lagi cocok. Periksa record TXT dan CNAME atau A di penyedia domain; nilainya ada di admin, menu Storefront dan domain.`,
          },
          {
            p: 'Bila pemeriksaan gagal tujuh hari berturut-turut, domain dinonaktifkan dan toko kembali ke alamat bawaan.',
          },
        ],
        adminFooter,
      );
    case 'domain_disabled':
      return build(
        `Domain ${data.domain ?? ''} dinonaktifkan`,
        [
          {
            p: `Domain ${data.domain ?? ''} dinonaktifkan karena pemeriksaan DNS gagal tujuh hari berturut-turut. Toko tetap dapat dibuka lewat alamat bawaan.`,
          },
          {
            p: 'Perbaiki record DNS, lalu buka menu Storefront dan domain di admin dan pilih "Periksa sekarang". Tautan email lama yang memakai domain ini tidak berfungsi selama domain nonaktif.',
          },
        ],
        adminFooter,
      );
  }
}
