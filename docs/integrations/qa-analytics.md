# QA analytics di staging
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: langkah memeriksa GA4, Meta, dan TikTok sebelum go-live (16.6, kontrak R1a [`17`](../contracts/r1a/17-kontrak-analytics.md) §7.2)

Dikerjakan pemilik, karena memerlukan akun platform. Uji otomatis hanya memakai server tiruan, jadi langkah ini adalah bukti pertama bahwa platform sungguhan menerima data Solva. Nama menu platform dapat berubah; diperiksa 2026-12-29.

Token tidak pernah ditulis di issue, PR, chat, atau tangkapan layar. Isi langsung di layar Analytics.

## 1. Siapkan akun

- [ ] Buat properti GA4, pixel Meta, dan pixel TikTok **khusus staging**. Id-nya wajib berbeda dari production. Event uji Meta dapat ikut terhitung di laporan, jadi jangan memakai pixel production.
- [ ] GA4: Admin → Data streams → stream web → Enhanced measurement. Matikan semua pilihan yang dapat dimatikan. Di pengaturan lanjutan Page views, matikan "Page changes based on browser history events". Solva mengirim `page_view` dan `search` sendiri, jadi pilihan yang menyala membuat event ganda.
- [ ] Meta: di pengaturan pixel, matikan pencocokan lanjutan otomatis (Automatic Advanced Matching) dan pencatatan event otomatis bila pilihannya ada.
- [ ] TikTok: di pengaturan pixel, matikan pencocokan lanjutan otomatis (Automatic Advanced Matching) dan cookie pihak pertama bila pilihannya ada.
- [ ] Server staging: `DEPLOYMENT_ENV=staging` di api, worker, dan storefront; `STOREFRONT_PUBLIC_SCHEME=https` di storefront dan worker; `INTEGRATION_SECRET_KEY` sama di api dan worker, berbeda dari production. Tanpa `https`, checkout ditolak.

## 2. Isi di Solva

- [ ] Admin → Analytics: isi id publik, token, dan tautan kebijakan privasi. Di luar production, kode uji Meta dan TikTok wajib diisi; ambil dari tab Test Events masing-masing.
- [ ] Untuk setiap tujuan, centang "Pasang tag di toko" dan "Kirim dari server", lalu simpan. Sesudah itu tekan "Aktifkan" di bagian pengiriman dari server (hanya Owner dan Tenant Administrator).
- [ ] Jalankan "Uji kirim" untuk ketiganya; kode uji Meta dan TikTok diketik lagi di sini. Untuk Meta dan TikTok, event `Purchase` senilai Rp10.000 muncul di Test Events. Untuk GA4, "berhasil" hanya berarti bentuknya benar: server validasi Google tidak memeriksa API secret dan tidak menampilkan event.

Kode uji platform dapat kedaluwarsa. Bila event tidak muncul, ambil kode baru dan simpan lagi.

## 3. Persetujuan

Pakai jendela penyamaran baru, dengan tab Network di alat pengembang browser terbuka.

- [ ] Sebelum memilih, dan sesudah "Tolak semua": tidak ada permintaan ke `googletagmanager.com`, `google-analytics.com`, `facebook.net`, `facebook.com`, atau `tiktok.com`.
- [ ] Hanya Analytics disetujui: permintaan ke Google ada; ke Meta dan TikTok tidak ada.
- [ ] Persetujuan ditarik lewat "Pengaturan privasi": permintaan berhenti dan cookie `_ga` hilang.

## 4. Event browser

Setujui semua, lalu belanja sekali: cari produk, buka kategori, buka produk, tambah ke keranjang, checkout, buat pesanan. Setiap event muncul **sekali** per tindakan, dengan isi di kolom terakhir.

| Tindakan | GA4 | Meta | TikTok | Isi |
|---|---|---|---|---|
| Kategori atau pencarian tampil | `view_item_list` | — | — | Nama daftar dan item |
| Pencarian | `search` | `Search` | `Search` | Kata kunci |
| Produk tampil | `view_item` | `ViewContent` | `ViewContent` | Item, nilai, `IDR` |
| Tambah ke keranjang | `add_to_cart` | `AddToCart` | `AddToCart` | Item, nilai, `IDR` |
| Checkout dibuka | `begin_checkout` | `InitiateCheckout` | `InitiateCheckout` | Item, nilai, `IDR` |
| Pesanan dibuat | `order_placed` | `AddPaymentInfo` | `AddPaymentInfo` | Item, nilai, `IDR`; ID event memuat id order, bukan nomor pesanan |

- **GA4:** Admin → DebugView. Aktifkan mode debug untuk browser Anda dengan Tag Assistant (tagassistant.google.com). Bila DebugView tetap kosong, pakai laporan Realtime.
- **Meta dan TikTok:** pixel berjalan di bingkai terisolasi, sehingga alamat semua event tertulis `/privasi/tag`; itu benar. Alat uji browser milik platform mungkin tidak mengenali bingkai itu, dan hal ini belum pernah dicoba dengan akun asli. Bila kosong, periksa tab Network: permintaan ke `facebook.com/tr` dan `analytics.tiktok.com` ada, lalu lihat Overview di Events Manager beberapa saat kemudian.
- [ ] Muat ulang halaman pesanan: `order_placed` tidak terkirim lagi.

## 5. `purchase` dan `refund` dari server

- [ ] Sebelum pembayaran diterima: **tidak ada** `purchase` di ketiga platform.
- [ ] Terima pembayaran di admin. Tunggu ±1 menit, lalu tekan "Muat ulang" di Status pengiriman: satu "Diterima" per tujuan.
- [ ] Meta dan TikTok: satu `Purchase` dari server di Test Events, dengan nilai barang tanpa ongkir. ID-nya id order, bukan nomor pesanan.
- [ ] GA4: satu `purchase` di laporan Realtime dengan `transaction_id` = id order (bukan nomor pesanan). Event server tidak muncul di DebugView, karena Solva tidak mengirim `debug_mode`. Laporan standar dapat baru terisi sesudah 24–48 jam; periksa lagi di sana. **Ini satu-satunya bukti bahwa API secret GA4 benar**, karena Google menjawab berhasil walau secret-nya salah.
- [ ] Batalkan pesanan yang sudah dibayar dan bayar refund-nya: satu `refund` di GA4 dengan nilai barang; tidak ada apa pun di Meta dan TikTok.
- [ ] Pesanan dari customer yang menolak: tidak terkirim, dan tercatat "tidak disetujui customer".
- [ ] **Hanya Meta dan TikTok:** isi token yang salah, bayar satu pesanan uji, lalu lihat layar Analytics: tujuannya bertanda "Token bermasalah". Kode galat TikTok yang tampil dicocokkan dengan dokumentasi resminya, karena daftar kode di kontrak §5.1 berasal dari pihak ketiga. Isi token yang benar, tekan "Ulangi", dan kirimannya diterima.

## 6. SEO dan kecepatan

- [ ] `pnpm seo:qa https://<toko-staging>` dengan contoh `--stok-habis`, `--pindah`, dan `--hapus`: 0 gagal.
- [ ] `curl -sI https://<admin-staging>/` memuat `x-robots-tag: noindex`.
- [ ] Lighthouse mobile untuk beranda, kategori, dan produk (`npx lighthouse <url>`, atau tab Lighthouse di Chrome): LCP < 2,5 detik, CLS < 0,1, TBT < 200 ms. LCP baru dapat terpenuhi dengan foto asli setelah S2d (DEF-R1A-148).
- [ ] Sesudah production boleh di-index: `pnpm seo:qa https://<toko> --production`, Rich Results Test untuk satu halaman produk, dan pengiriman sitemap di Search Console.

Hasil dicatat di issue QA: tanggal, siapa, dan butir yang gagal beserta tangkapan layar tanpa token dan tanpa data customer.
