# Kontrak R1a — 17 Analytics, consent, dan QA SEO (S11)

> Bagian dari kontrak slice R1a. Sumber perilaku: [Bagian 16](../../analytics.md), [3.1.19](../../requirements/19-analytics.md), [Bagian 15](../../seo.md), [security 12.4–12.5](../../security.md), [data-model 9.7](../../data-model.md), ADR-022, ADR-046, kontrak [`08`](08-erd-storefront.md), [`09`](09-kontrak-checkout.md), [`10` §7](10-kontrak-pembayaran.md), [`12`](12-kontrak-refund.md), dan [`16` §4](16-kontrak-audit-ekspor.md). FR: FR-136–FR-140. Bila kontrak ini bertentangan dengan Bagian 15 atau 16, Bagian itu yang berlaku kecuali disebut di sini sebagai DEF.
>
> Status: **disetujui pemilik** 2026-12-29 (#222); §9 disetujui sebagai DEC-R1A-125–141, berurutan dengan nomor barisnya.

## 0. Lingkup

| Bagian | S11 | Lain |
|---|---|---|
| Banner consent, catatan consent, dan penarikannya | ✔ | |
| Atribusi di order | ✔ | |
| Data layer browser dan tag GA4, Meta, TikTok | ✔ | |
| `purchase` dan `refund` dari server | ✔ | |
| Pengaturan tujuan per storefront, uji kirim, dan status pengiriman | ✔ | |
| QA SEO untuk halaman yang sudah ada | ✔ (§7) | Artikel dan gambar WebP/AVIF di S2d; domain custom di S2c |
| Event `sign_up` | | S2b, bersama akun customer (DEF-R1A-139) |
| Laporan KPI 16.1 di dalam admin | | Tidak di R1a; dibaca di GA4 dan platform iklan (§9 #14) |
| Google Tag Manager | | Tidak di R1a (§9 #3) |
| Halaman kebijakan privasi di storefront | | S2d; sampai itu memakai URL yang diisi tenant (§2.1) |

## 1. Modul

Modul **Analytics** memiliki `analytics_settings`, `analytics_destinations`, `consent_notices`, `consent_records`, `order_attributions`, dan `analytics_deliveries`. Ia membaca Order, Payment, dan Refund lewat service modulnya. Checkout memanggilnya untuk menyimpan atribusi di transaksi order; kegagalan atribusi **tidak pernah** menggagalkan checkout: nilai yang tidak sah dibuang sebelum ditulis, dan penulisannya berada di dalam `SAVEPOINT`, sehingga galat database apa pun hanya membatalkan atribusinya [K]. Kepemilikan `order_attributions` mengikuti architecture 7.4, bukan data-model 9.7 (DEF-R1A-144).

## 2. Tujuan (destination)

### 2.1 Pengaturan

Satu baris per storefront per platform (`GA4`, `META`, `TIKTOK`):

| Kolom | Isi |
|---|---|
| `public_id` | Measurement ID, Pixel ID, atau Pixel Code; tampil di HTML |
| `secret` | API secret atau access token; AES-256-GCM dengan `INTEGRATION_SECRET_KEY` dan AAD `(tenant, company, storefront, destination)`; tidak pernah dikembalikan ke klien, hanya "terisi" dan tanggalnya [K] |
| `test_event_code` | Meta dan TikTok |
| `environment` | Diisi server dari `DEPLOYMENT_ENV` saat disimpan |
| `browser_enabled`, `server_enabled` | Terpisah; `server_enabled` mensyaratkan `secret` |

- **Per storefront di database, bukan env** (DEF-R1A-140). `.env.example` mendaftar satu pasang kredensial per deployment; pada deployment bersama itu akan mengirim konversi semua tenant ke satu akun iklan. Variabel itu dihapus dari `.env.example`.
- `analytics_settings` (satu baris per storefront) menyimpan **URL kebijakan privasi** (`https`) dan `policy_version`. Tanpa URL itu tidak ada tujuan yang dapat diaktifkan, karena banner wajib menunjuk ke informasinya. Teks banner berasal dari Solva dan tidak dapat diubah tenant.
- Menyimpan mensyaratkan `storefront.manage`; membaca `analytics.read`. Setiap perubahan diaudit: tujuan, kolom yang berubah, dan status; tanpa nilai secret. Secret tidak ikut ekspor data.
- **Modul `analytics.server_side`** (default `DISABLED`, 3.1.1.7) diaktifkan sendiri oleh pemegang `module.manage` (Owner dan Tenant Administrator); menyimpan tujuan tidak pernah mengubahnya. Aktivasi ditolak bila belum ada tujuan dengan `secret`. Saat `DISABLED`, tidak ada event server yang diantre maupun dikirim; tag browser tetap menurut `browser_enabled`.
- **Pengaturan tag tidak pernah ditulis di HTML yang di-cache.** Browser mengambilnya dari `GET /privasi/pengaturan` (`no-store`, §6) sesudah halaman dimuat, sehingga perubahan berlaku untuk halaman baru paling lambat 60 detik.
- Storefront internal order manual tidak dapat memiliki tujuan.

### 2.2 Pemisahan lingkungan [K]

- Worker dan storefront hanya memakai baris yang `environment`-nya sama dengan `DEPLOYMENT_ENV` proses itu. Database production yang dipulihkan ke staging karena itu tidak mengirim apa pun ke akun production.
- Di luar production, Meta dan TikTok wajib `test_event_code` dan mengirimkannya; di production kode itu ditolak kecuali lewat "Uji kirim" (§6).
- Id yang sama dengan baris lingkungan lain tidak dapat dideteksi lintas database; checklist QA (§7.2) memeriksanya.

## 3. Consent

### 3.1 Dasar

UU 27/2022 dan **PP 33/2026** (berlaku 16 Januari 2027) mensyaratkan persetujuan yang bebas, sadar, spesifik, dan tidak ambigu; informasi sebelum persetujuan; layanan yang tidak dikurangi bila ditolak; bukti; serta penghentian paling lambat 3 × 24 jam dan pemberitahuan sesudah penarikan (Pasal 32–36 dan 92). Kontrak ini mengikuti ringkasan pasal itu; **tinjauan legal tetap diperlukan sebelum go-live** (OD-16, DEF-R1A-141), termasuk soal data yang dikirim ke penerima di luar negeri (Pasal 165 menurut sumber sekunder; belum dibaca dari teks resminya).

### 3.2 Banner

- Tampil bila storefront punya minimal satu tujuan aktif dan pengunjung belum memilih untuk versi yang berlaku. Tanpa tujuan aktif: tanpa banner dan tanpa cookie baru. Tujuan aktif = "Pasang tag" atau "Kirim dari server" dicentang, juga selama modul server masih nonaktif, supaya mengaktifkan modul tidak menanyakan ulang semua pengunjung.
- Kategori: **Diperlukan** (selalu aktif, hanya dijelaskan), **Analytics** (Google Analytics), **Pemasaran** (Meta, TikTok, dan sinyal iklan Google). Kategori tanpa tujuan aktif tidak ditampilkan.
- Tiga tombol sejajar dengan tampilan yang sama kuat: "Tolak semua", "Atur", "Terima semua". Tidak ada pilihan yang sudah tercentang. Menutup atau mengabaikan banner bukan persetujuan [K].
- Isi: tujuan setiap kategori, nama penerima datanya, tautan kebijakan privasi toko, dan cara mengubah pilihan.
- Tautan **"Pengaturan privasi"** di kaki setiap halaman membuka pilihan itu lagi, juga sesudah menolak. Mengubah pilihan sama mudahnya dengan memberi.
- Dirender di browser, karena HTML-nya di-cache bersama. Posisinya melayang di bawah, sehingga tidak menggeser isi (NFR-005), tidak menutup tombol bayar, dapat dipakai dengan keyboard, dan tidak mengunci fokus.
- Menolak tidak mengurangi fungsi apa pun [K].

### 3.3 Catatan

- Pilihan disimpan di cookie pihak pertama `solva_consent` (versi, id subjek acak, pilihan; 12 bulan) dan di `consent_records` lewat `storefront.consent.record`. Cookie ini dan `solva_attr` ditulis lewat `Set-Cookie` server storefront, per host, karena sebagian browser membatasi umur cookie yang ditulis JavaScript menjadi 7 hari. Sesudah 12 bulan ditanya lagi.
- `consent_records`: storefront, `subject_ref` (UUID acak, bukan id perangkat checkout), kategori, **`recipients`** (tujuan yang disebut di banner untuk kategori yang disetujui), `policy_version`, `notice_hash` (SHA-256 teks yang ditampilkan), `granted_at`, `withdrawn_at`. Teksnya disimpan sekali per hash di `consent_notices`, supaya bukti dapat ditunjukkan. Pilihan baru menutup baris lama dan menambah baris; baris lama tidak diubah selain `withdrawn_at`. Penolakan juga dicatat.
- `policy_version` naik otomatis saat penerima bertambah atau teks banner berubah, sehingga persetujuan untuk Meta tidak berlaku untuk TikTok yang ditambahkan kemudian, di browser maupun di server (§5.2) [K]. Server menolak **persetujuan** dengan `policy_version` atau `notice_hash` yang tidak berlaku, lalu banner dimuat ulang; penolakan dan penarikan selalu diterima. Mengurangi penerima tidak menanyakan ulang.
- Tag baru dimuat sesudah server menjawab bahwa catatannya tersimpan. Bila gagal, banner tetap tampil.
- Tanpa IP, email, atau id customer di catatan ini. Batas laju per alamat klien, karena satu alamat dapat dipakai banyak orang: 30 persetujuan dan, terpisah, 120 penolakan per 10 menit. Penolakan yang melewati batas tetap berlaku di browser, hanya tidak dicatat. Penarikan atas subjek yang sudah ada tidak dibatasi; penarikan yang berulang atau atas subjek yang tidak dikenal tidak menulis apa pun.

### 3.4 Penarikan

- Berlaku seketika di browser: tag kategori yang ditarik tidak dimuat lagi, sinyal Google-nya menjadi `denied`, dan cookienya dihapus: `_ga*` untuk Analytics; `_fbp`, `_fbc`, `_ttp`, dan click ID di `solva_attr` untuk Pemasaran. `solva_attr` dihapus seluruhnya bila keduanya ditarik. Kategori yang tidak ditarik tetap berjalan. Pesan "Pelacakan sudah dihentikan" tampil sesudah server mencatatnya. Bila gagal, tag tetap berhenti, browser mencoba lagi (juga pada kunjungan berikutnya), dan halaman menampilkan "Belum tercatat, akan dicoba lagi" [K].
- Di server: setiap pengiriman membaca catatan **terbaru** milik subjek order itu, bukan salinan saat checkout. Order yang belum dibayar saat consent ditarik tidak dikirim [K].
- **Perangkat lain atau cookie hilang:** "Pengaturan privasi" di `/pesanan` juga menampilkan dan menarik persetujuan order yang sedang dibuka, dibuktikan oleh akses ordernya (bagian "Privasi pesanan ini" di halaman itu, yang juga tampil bila toko sudah mematikan semua tujuannya). Penarikan ini selalu untuk kedua kategori. Bila customer menghubungi toko, staf mencatat penarikan dari rincian order dengan alasan; keduanya menutup catatan subjek order itu dan diaudit (§9 #16). Alasan staf tidak disimpan di audit, hanya panjangnya, karena dapat memuat data pribadi; penarikan yang tidak mengubah apa pun tidak diaudit.
- **Pilihan yang berlaku di browser dibaca dari `consent_records` setiap halaman dimuat**, bukan dari cookie [K]. Penarikan dari perangkat lain atau oleh staf karena itu menghentikan browser asal pada halaman berikutnya. Bila server tidak dapat menjawab, tidak ada yang dilacak.
- Penarikan juga menghentikan tab lain di browser yang sama dan halaman yang dibuka lewat tombol Kembali [K]. Penarikan yang belum tercatat dikirim ulang dengan tanda "hanya mengurangi", sehingga tidak pernah menjadi persetujuan untuk penerima yang baru [K].
- Penarikan dibaca lagi tepat sebelum panggilan ke platform. Pengiriman yang sudah berjalan saat itu tidak dapat dibatalkan.
- Data yang sudah terkirim tidak dapat ditarik dari platform; teks penarikan menyebutkannya.

### 3.5 Google Consent Mode

Memakai mode **basic**: tag Google tidak dimuat sebelum ada persetujuan, dan tidak ada ping tanpa cookie (§9 #2). `analytics_storage` mengikuti kategori Analytics; `ad_storage`, `ad_user_data`, dan `ad_personalization` mengikuti Pemasaran. 16.5 "GA4 mengikuti Consent Mode" dibaca begini: tanpa persetujuan Analytics, GA4 tidak menerima apa pun, dari browser maupun server.

## 4. Browser

### 4.1 Tag

- Dimuat storefront sendiri sesudah persetujuan dan sesudah halaman selesai dimuat: `gtag.js`, Meta Pixel, dan TikTok Pixel. `window.dataLayer` menurut 16.3 baru dibuat sesudah persetujuan; sebelumnya event halaman yang terbuka hanya ada di memori halaman itu.
- **Pixel Meta dan TikTok berjalan di bingkai terisolasi** `/privasi/tag` (`sandbox` tanpa `allow-same-origin`) [K]. Diuji dengan skrip aslinya (2026-12-29): keduanya selalu mengirim alamat halaman lengkap dengan query, dan TikTok menulis cookie di domain induk. Di bingkai itu alamat yang terbaca hanya `/privasi/tag` beserta click ID platformnya, cookie toko tidak terjangkau, dan form checkout tidak dapat dibaca. Akibatnya semua event browser di laporan Meta dan TikTok beralamat `/privasi/tag`, dan cookie pihak pertama `_fbp`, `_fbc`, `_ttp` tidak ada (§9 #17); pencocokan bertumpu pada click ID, cookie pihak ketiga, dan data server.
- Pengumpulan otomatis dimatikan sejauh API-nya mengizinkan: event otomatis dan pencocokan lanjutan Meta, serta pencocokan otomatis TikTok. Pengaturan di sisi akun platform (misalnya *enhanced measurement* GA4) diperiksa lewat checklist (§7.2).
- **Tidak ada tag** di `/pesanan/akses/…`, karena URL-nya memuat token [K], di admin, dan di halaman galat.
- Alamat dan perujuk yang dilaporkan ke Google hanya origin dan path, ditambah parameter kampanye; query lain dibuang, dan judul halaman pencarian diganti karena memuat istilahnya. Selain event 16.3, GA4 menerima `page_view` per halaman untuk menghitung kunjungan.
- **Cookie platform per host** [K]. Toko di subdomain platform berbagi domain induk, sehingga cookie tingkat domain akan terbaca toko milik tenant lain. `gtag` disetel per host; Pixel tidak dapat menulis cookie dari bingkainya.

### 4.2 Event

Event dan parameter mengikuti 16.3, dengan kepastian berikut:

| Event | Pemicu | `event_id` |
|---|---|---|
| `view_item_list` | Kategori dan pencarian tampil; paling banyak 50 item | acak |
| `view_item` | Produk tampil; ganti varian mengirim lagi | acak |
| `search` | Pencarian halaman pertama. Istilah yang memuat `@` atau 7 digit atau lebih, juga bila dipisah spasi atau tanda baca, diganti `[disembunyikan]` | acak |
| `add_to_cart` | Sesudah server menyimpan penambahan; hanya selisih jumlah yang bertambah | acak |
| `begin_checkout` | `/checkout` dibuka, sekali per keranjang per sesi tab | acak |
| `order_placed` | Sekali, tepat sesudah checkout berhasil; membuka ulang `/pesanan` tidak mengirim lagi | `order_placed:<id order>` |

- **Nomor pesanan tidak pernah dikirim ke platform** (DEC-R1A-158) [K]. `order_id`, `transaction_id`, dan `event_id` memakai **id order** (`orders.id`, UUIDv7: tanpa nomor urut, tetapi memuat waktu pembuatan order), bukan nomor `SO-…`.
- `add_to_cart` dan `order_placed` terjadi sebelum redirect 303. Server menitipkan penanda sekali pakai di cookie berumur 60 detik, yang dihapus halaman berikutnya sebelum event dikirim. Penanda itu hanya ditulis bila pengunjung sudah menyetujui sesuatu.
- `event_id` acak hanya untuk event yang semata-mata dari browser; tidak ada pasangan server yang perlu dideduplikasi (DEF-R1A-145).
- `purchase` tidak pernah dikirim dari browser [K].
- Nama platform mengikuti 16.3; `purchase` di TikTok = **`Purchase`** (nama baru untuk `CompletePayment`, diperiksa 2026-12-29).
- Event yang terjadi sebelum persetujuan tidak disimpan dan tidak dikirim belakangan, kecuali event halaman yang sedang terbuka saat pengunjung menyetujui.
- Kegagalan memuat atau menjalankan tag tidak mengganggu halaman.

### 4.3 Atribusi

- Saat mendarat, browser membaca lima UTM di 9.7 (`source`, `medium`, `campaign`, `content`, `term`), `gclid`, `fbclid`, `ttclid`, path, dan **host** perujuk. Path `/pesanan…` tidak pernah direkam, dan server juga menolaknya, karena dapat memuat token [K]. Nilai UTM yang memuat `@` atau berbentuk telepon Indonesia (`+62`, `62`, atau `0`, diikuti `8` dan 7 digit atau lebih, dengan pemisah apa pun, juga bila ter-*encode*) dibuang, begitu juga click ID dan cookie platform yang berbentuk begitu; id kampanye numerik tetap tersimpan. Sebelum memilih, nilainya hanya di `sessionStorage` tab itu dan tidak dikirim ke mana pun. Sesudah setuju dipindah ke cookie `solva_attr` (90 hari); sesudah menolak dihapus.
- UTM, path, dan host perujuk memerlukan persetujuan Analytics **atau** Pemasaran; click ID memerlukan Pemasaran.
- Kunjungan berparameter kampanye mengganti nilai lama seluruhnya; kunjungan langsung tidak mengubahnya (sentuhan terakhir bukan langsung).
- Saat checkout, storefront meneruskan `solva_attr`, `solva_consent`, `_ga`, `_ga_<id>`, `_fbp`, `_fbc`, `_ttp`, dan user agent ke `order.checkout` di kolom terpisah, di luar hash idempotency (perubahan `09` §4.2 butir 1). API memvalidasi bentuk dan panjangnya. Yang menentukan persetujuan adalah `consent_records` untuk subjek itu di storefront dari `Host`, **bukan** isi cookie [K]; subjek yang tidak dikenal dianggap tidak setuju.
- `order_attributions` ditulis di transaksi order, satu baris per order storefront: kolom data-model 9.7 ditambah `subject_ref`, `ga_client_id`, dan `ga_session_id`. `consent_state` adalah keadaan saat checkout dan tidak berubah; `analytics_withdrawn_at` dan `marketing_withdrawn_at` mencatat penarikan sesudahnya, sehingga menyetujui lagi tidak menghidupkan order lama [K]. Sesudah ditulis, nilainya hanya dapat dikosongkan (dijaga database). Tanpa persetujuan, barisnya hanya memuat keadaan consent, tanpa `subject_ref`. Click ID, cookie platform, dan user agent hanya disimpan untuk platform yang ada di `recipients` persetujuannya. Checkout menunggu penarikan yang bersamaan paling lama 250 milidetik; lewat dari itu ordernya tetap jadi tanpa atribusi. `client_ip_hash` tidak diisi, karena hash checkout sudah ada di `orders` dan tidak dapat dipakai platform (DEF-R1A-142).

## 5. Server

### 5.1 Antrean

- Consumer `payment.paid` dan `refund.paid` menulis `analytics_deliveries`, satu baris per tujuan server yang aktif bila modulnya `ACTIVE`, unik `(event_id, destination)` per company. Payload **tidak disimpan**; disusun saat mengirim.
- `event_id` = `purchase:<id order>` dan `refund:<id refund>`. Baris antrean yang masih memakai nomor pesanan ditulis ulang oleh migration menjadi `purchase:<id order>`, sehingga tidak ada kiriman ulang yang memuat nomor. Yang sudah terkirim ke platform tidak dapat diperbaiki.
- Status: `PENDING` → `SENT`, `SKIPPED` (dengan alasan), atau `FAILED`. Alasan: `NO_CONSENT`, `WITHDRAWN`, `NO_IDENTIFIER`, `EXPIRED`, `NOT_APPLICABLE`, `DISABLED`, `WRONG_ENVIRONMENT`.
- Dikirim di **loop dan pool koneksi sendiri** (paling banyak 1 koneksi, tidak dipegang selama menunggu platform; `max_connections` development hanya 20), terpisah dari loop utama dan rekonsiliasi, supaya platform yang diam tidak menunda kedaluwarsa pesanan atau email [K]. Sewa per baris seperti notifikasi (`10` §7.1), panggilan di luar transaksi, batas 10 detik per panggilan, satu event per permintaan. Tujuan yang gagal 3 kali beruntun dijeda 5 menit. Setiap platform punya antrean sendiri di putaran itu (4 tujuan bersamaan), tujuan yang sedang gagal dikerjakan terakhir, dan satu putaran dibatasi 30 detik sebelum antrean dipindai lagi, sehingga platform yang diam tidak menahan platform lain [K]. Toko lain di platform yang sama dapat tertunda beberapa putaran selama gangguannya berlangsung.
- Ulang 5 kali: 1, 5, dan 30 menit, 2 jam, lalu 12 jam; semuanya di dalam 24 jam. Sesudah itu `FAILED`. Setiap pengiriman, yang pertama maupun ulang, menjadi `EXPIRED` bila melewati batas platform sejak waktu eventnya (`paid_at` untuk `purchase`, waktu refund dibayar untuk `refund`): GA4 72 jam, Meta dan TikTok 7 hari.
- Hasil ditentukan dari status HTTP **dan** isi jawaban: kode galat Meta dan `code` TikTok (0 = berhasil), karena keduanya dapat melaporkan galat di badan respons. Galat jaringan, 408, 429, 5xx, dan kode sementara platform diulang; selain itu langsung `FAILED`. Daftar kodenya diperiksa ke dokumentasi resmi di PR 3.
- **Kode yang dipakai (diperiksa 2026-12-29).** Meta: diulang 1, 2, 4, 17, 32, 341, 613, kode negatif, dan `is_transient`; token ditolak 10, 102, 104, 190, 200, 294, dan 100 dengan subkode 33 (pixel tidak ada atau tokennya tidak berhak). TikTok: diulang 40016, 40100, 40132, 40133, 5xxxx, 60001; token ditolak 40001, 40102, 40104, 40105, 40106. HTTP 401 dan 403 juga berarti token ditolak. Kode TikTok berasal dari pihak ketiga yang membaca halaman resminya, karena halaman itu tidak terbaca tanpa browser; dipastikan lagi saat QA (§7.2).
- `last_error` hanya kode, tidak pernah teks dari platform [K]. Kegagalan karena isi satu order tidak dihitung sebagai kegagalan tujuan.
- Token yang ditolak menandai tujuannya "bermasalah" dan tampil di admin; kirimannya `FAILED` dan dapat diulang sesudah token diganti. Tandanya hilang bila akun atau tokennya diganti atau ada kiriman yang berhasil, bukan karena pengaturan lain diubah.
- Token yang tidak dapat dibuka (kunci worker salah atau sudah diganti) juga menandai tujuannya, tetapi kirimannya tetap `PENDING` tanpa memakai percobaan: tujuannya dijeda 5 menit, galatnya masuk log worker, dan antreannya terkirim sendiri sesudah kunci dibetulkan atau token diisi ulang, selama belum `EXPIRED`.
- GA4 menjawab 2xx walau payload-nya salah, jadi `SENT` berarti **diterima, belum tentu tercatat**. Layar menuliskannya begitu; kebenaran bentuknya diuji lewat server validasi GA4 di "Uji kirim".

### 5.2 Siapa yang dikirim

| Tujuan | Syarat |
|---|---|
| GA4 | Persetujuan Analytics masih berlaku dan `ga_client_id` ada. `consent.ad_user_data` dan `ad_personalization` mengikuti Pemasaran |
| Meta | Persetujuan Pemasaran masih berlaku, dan user agent ada (wajib untuk event web) |
| TikTok | Persetujuan Pemasaran masih berlaku |

Untuk ketiganya, tujuan itu harus ada di `recipients` persetujuannya; tujuan yang ditambahkan sesudah customer menyetujui berstatus `NO_CONSENT` [K]. Yang dibaca adalah persetujuan terbaru (§3.4): bila customer menyetujui lagi banner yang sudah menyebut tujuan baru itu, order lamanya yang belum dikirim ikut dikirim ke sana. Order yang lebih tua dari 180 hari berstatus `NO_IDENTIFIER` untuk ketiganya, juga bila job penghapusannya (§5.5) belum berjalan [K].

- Order manual dan order saldo awal tidak punya consent, jadi tidak pernah dikirim. Late payment yang dipulihkan dikirim, karena menghasilkan `payment.paid`; yang ditutup dengan refund tidak.
- **Akibatnya, `purchase` di platform lebih sedikit daripada penjualan sebenarnya.** ROAS dari platform hanya mencakup customer yang setuju; angka penjualan yang benar tetap di Solva.
- **Transfer yang diperiksa keesokan harinya:** GA4 hanya menggabungkan event server ke sesi asalnya bila dikirim dalam 24 jam sejak sesi itu dimulai. Sesudahnya pembelian tetap terhitung, tetapi sumber iklannya di GA4 dapat hilang. Sumber yang pasti adalah UTM per order di Solva.

### 5.3 `purchase`

- `value` = nilai barang sesudah diskon termasuk PPN, tanpa ongkir dan kode unik; `shipping`, `tax`, dan `items[]` menurut 16.3, dari **seluruh baris order seperti saat dipesan**. Pembatalan per baris hanya mungkin sesudah lunas dan dilaporkan lewat `refund`, jadi tidak mengurangi `purchase` walau pengirimannya tertunda [K]. Kelebihan bayar tidak menambah `value`.
- Waktu event = `paid_at`, bukan waktu checkout.
- **Meta dan TikTok:** email dan telepon order di-normalisasi (huruf kecil tanpa spasi; `62…` tanpa `+`; TikTok memakai `+62…`) lalu di-hash SHA-256; click ID, cookie platform, dan user agent apa adanya (Meta menerima click ID dalam bentuk `fbc`, yang disusun dari `fbclid` bila cookie `_fbc` tidak ada); `action_source` = web; URL = beranda storefront. **Alamat IP tidak dikirim** (§9 #8).
- **GA4:** tanpa email dan telepon.
- Nama, alamat, dan isi catatan tidak pernah dikirim [K].
- Token Meta dan TikTok dikirim di header atau badan permintaan. `api_secret` GA4 hanya dapat lewat query, jadi URL permintaan tidak pernah masuk log atau `last_error` [K].

### 5.4 `refund`

Hanya ke GA4 (16.3), dan hanya untuk alasan `ORDER_CANCELLED` atau `LINE_CANCELLED` pada order yang `purchase`-nya `SENT` ke GA4; selain itu `NOT_APPLICABLE`, karena nilainya tidak pernah dihitung sebagai pembelian. Selama `purchase` masih `PENDING`, `refund` menunggu. Mengulang `purchase` yang `FAILED` secara manual membuka lagi `refund` yang dilewati karenanya, supaya GA4 tidak mencatat pembelian tanpa refund. `value` = jumlah refund dikurangi porsi ongkirnya; tanpa `items[]`, karena refund tidak menyimpan barisnya (DEF-R1A-146). Panggilan `refund` yang habis waktu tidak diulang otomatis, karena GA4 tidak menjamin deduplikasinya; statusnya `FAILED` dengan catatan "mungkin sudah diterima". Hal yang sama berlaku bila sambungan terputus atau worker berhenti sebelum hasilnya tercatat.

Batasan yang diterima: `purchase` yang habis waktu mungkin sudah diterima GA4. Bila percobaan berikutnya berakhir selain `SENT`, `refund`-nya tetap `NOT_APPLICABLE`, sehingga GA4 dapat mencatat pembelian tanpa refund. Saat mode kode unik `ADD_1_999` dibangun (R1b), refund pembatalan ikut memuat kode uniknya; nilai yang dikirim ke GA4 harus dikurangi kode itu.

### 5.5 Penghapusan identitas

Job harian mengosongkan click ID, cookie platform, `ga_client_id`, `ga_session_id`, dan user agent **180 hari** sesudah order dibuat; UTM, path, dan host perujuk tidak ikut. Saat consent ditarik, kolom kategori itu dikosongkan di transaksi penarikannya, di semua order milik subjek yang sama: `ga_client_id` dan `ga_session_id` untuk Analytics; click ID, cookie platform, dan user agent untuk Pemasaran. UTM, path, dan host perujuk tetap untuk penghapusan 180 hari, tetapi ikut dikosongkan bila tidak ada lagi kategori yang disetujui order itu. Checkout yang berjalan bersamaan dengan penarikan ikut dikosongkan [K]. Refund sesudah itu menjadi `NO_IDENTIFIER`. `consent_records` disimpan sebagai bukti, dan `analytics_deliveries` (tanpa data pribadi) sebagai catatan kiriman, sampai OD-12 diputuskan.

## 6. Procedure dan layar

| Procedure | Permission |
|---|---|
| `storefront.consent.settings` (id publik, kategori, versi, dan teks banner) | Publik |
| `storefront.consent.record` | Publik; Host menentukan storefront. Bernama `storefront.*` karena domain toko hanya meneruskan awalan itu (DEF-R1A-147). Dipanggil lewat rute storefront di bawah |
| `storefront.consent.check` (pilihan yang masih berlaku untuk satu subjek) | Publik; 1.200 per 10 menit per alamat klien, karena dibaca sekali per halaman dan satu alamat dapat dipakai banyak orang |
| `storefront.consent.withdrawForOrder` | Publik dengan akses order |
| `analytics.consent.withdrawForOrder` | `customer.manage` (Owner, Tenant Administrator, Customer Support); alasan wajib |
| `analytics.serverModule.set` (aktif atau nonaktif) | `module.manage`; memanggil `modules.setState` dan menolak aktivasi tanpa tujuan ber-`secret` |
| `analytics.settings.get` | `analytics.read` |
| `analytics.settings.update`, `analytics.settings.testSend` | `storefront.manage`; `idempotencyKey` untuk update |
| `analytics.delivery.list` (ringkasan 7 hari dan daftar gagal), `analytics.delivery.retry` | `analytics.read`; ulang perlu `storefront.manage` |
| `analytics.consent.summary` (jumlah setuju dan menolak per kategori), `analytics.consent.forOrder` (bukti satu order) | `analytics.consent.read` |

Rute di server storefront, semuanya `no-store` dan di luar `/api/`, karena Caddy menjawab 404 untuk `/api/*` di domain toko selain `storefront.*`:

| Rute | Isi |
|---|---|
| `GET /privasi/pengaturan` | Id publik, kategori, versi, dan teks banner |
| `POST /privasi/consent` | Mencatat pilihan, lalu menulis `solva_consent` dan `solva_attr` |
| `POST /privasi/atribusi` | Memperbarui `solva_attr` saat pengunjung yang sudah setuju datang lewat kampanye baru. Persetujuan dibaca dari `consent_records` lewat `storefront.consent.check`, dengan batas yang sama; tidak menulis ke database |

Rute `POST` memeriksa Origin dan meneruskan alamat klien seperti `09` §4.1. Uji keduanya lewat Caddy, bukan hanya langsung ke server storefront.

- **SCR-032**, banner di storefront (§3.2).
- **SCR-035**, layar baru "Analytics": pengaturan per storefront, tombol pengiriman server untuk pemegang `module.manage`, "Uji kirim", jumlah terkirim, dilewati, dan gagal beserta alasannya, dan ringkasan consent.
- **SCR-012**, rincian order: sumber kunjungan (UTM dan host perujuk) untuk pemegang `analytics.read`; keadaan persetujuan, "Lihat bukti persetujuan", dan "Catat penarikan persetujuan" menurut permission di atas.
- "Uji kirim" memakai data sintetis: GA4 lewat server validasi, tanpa masuk laporan; Meta dan TikTok dengan `test_event_code` yang diketik saat itu. Server validasi GA4 tidak memeriksa API secret; layar menyebutkannya. Paling banyak 10 kali per 10 menit per pengguna.
- Ekspor data (`16` §4): UTM, path, dan host perujuk masuk jenis "Order"; kolom lain, `consent_records`, dan `analytics_destinations` tidak ikut.

## 7. QA

### 7.1 SEO (15.5)

- Butir yang dapat diperiksa mesin menjadi uji: isi HTML tanpa JavaScript, title, deskripsi, canonical, JSON-LD beserta kolom wajibnya, stok 0, perubahan slug satu langkah, produk dihapus, `sitemap.xml` hanya berisi URL 200 yang boleh di-index, `robots.txt`, dan `noindex`.
- Skrip `pnpm seo:qa <origin>` menjalankan pemeriksaan yang sama terhadap staging, hanya dengan `GET` tanpa JavaScript dan cookie, jadi tidak menulis data. Tanpa `--production` setiap jawaban wajib `noindex`; dengan `--production` wajib boleh di-index. Slug lama, produk dihapus, dan stok 0 tidak dapat ditebak skrip, jadi contohnya disebut penguji (`--pindah`, `--hapus`, `--stok-habis`). Deskripsi yang kosong dan produk tanpa gambar hanya peringatan, karena berasal dari isian toko; deskripsi beranda baru dapat diisi di S2d.
- Storefront di luar production mengirim `X-Robots-Tag: noindex` di setiap jawaban; admin mengirimnya dari Caddy di semua lingkungan (13.6).
- **Lighthouse mobile** untuk beranda, kategori, dan produk, dengan dan tanpa tag, dicatat di PR. Target laboratorium: LCP < 2,5 dtk, CLS < 0,1, dan TBT < 200 ms sebagai pengganti INP, yang hanya dapat diukur dari pengunjung nyata (DEF-R1A-143). **Hasil 2026-12-29:** CLS dan TBT memenuhi target di ketiga halaman, dengan dan tanpa tag. LCP memenuhi target bila gambarnya seukuran rendition (±35 KB di daftar, ±125 KB di halaman produk), tetapi ±3,7 detik dengan unggahan asli ±415 KB, karena R1a belum mengecilkan gambar. Target LCP karena itu diperiksa lagi setelah S2d dan sebelum go-live (DEF-R1A-148).
- Ditunda: artikel, WebP/AVIF, dan ukuran gambar (S2d); domain custom (S2c). Checklist penuh dijalankan sebelum go-live.
- Rich Results Test, validator sitemap, dan Search Console memerlukan situs yang dapat diakses publik, jadi dikerjakan pemilik di staging.

### 7.2 Analytics (16.6)

Panduan QA di [`docs/integrations/qa-analytics.md`](../../integrations/qa-analytics.md): DebugView, Test Events Meta, dan uji TikTok; setiap event 16.3 terlihat sekali dengan parameter lengkap; `purchase` tidak muncul untuk order yang belum dibayar; id staging berbeda dari production; pengumpulan otomatis di akun platform mati. Akun dan token dibuat pemilik; agen hanya menguji terhadap server tiruan.

## 8. Data dan keamanan

- Migration `0032_analytics`: `analytics_settings`, `analytics_destinations`, `consent_notices`, `consent_records`. `order_attributions` dan `analytics_deliveries` menyusul dalam migration PR yang memakainya (2 dan 3). RLS `FORCE`, FK komposit, grant per kolom; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.
- `INTEGRATION_SECRET_KEY` (32 byte, base64) di api dan worker. Kosong: layar menolak menyimpan secret dan worker melewati pengiriman server dengan galat saat mulai; api, checkout, dan job lain tetap berjalan. Mengganti kunci mengharuskan token diisi ulang.
- `payment.paid` tidak pernah menunggu analytics.
- Uji memakai server HTTP tiruan; tidak ada panggilan ke platform dari CI.

## 9. Keputusan kontrak (disetujui pemilik DEC-R1A-125–141)

| # | Aturan | Nilai | Alasan |
|---|---|---|---|
| 1 | Pengunjung yang belum memilih atau menolak | Tidak dilacak sama sekali, termasuk GA4 | Persetujuan harus eksplisit. Akibatnya jumlah kunjungan di GA4 lebih kecil dari sebenarnya |
| 2 | Google Consent Mode | **Basic**. Pilihan lain: advanced, yang mengirim ping tanpa cookie ke Google sebelum ada persetujuan | Lebih aman secara hukum; yang hilang adalah perkiraan konversi yang lebih rinci dari Google |
| 3 | Google Tag Manager | Tidak di R1a; tag dimuat Solva sendiri | GTM menjalankan skrip apa pun di halaman checkout dan dapat mengirim `purchase` atau data pribadi di luar aturan ini |
| 4 | Tempat kredensial | Per storefront di database, terenkripsi, diisi lewat admin | 16.6 meminta per storefront; satu kredensial di env akan mencampur data semua tenant |
| 5 | Siapa mengaturnya | Tujuan dan tag browser: pemegang `storefront.manage` (Owner, Tenant Administrator, Marketing / Content Editor). Mengaktifkan pengiriman server: hanya Owner dan Tenant Administrator (`module.manage`) | Mengikuti matriks permission; perubahan diaudit |
| 6 | URL kebijakan privasi | Wajib sebelum tujuan pertama aktif | Tanpa informasi, persetujuannya tidak sah. **Pekerjaan pemilik:** menyiapkan halamannya |
| 7 | Umur pilihan | 12 bulan, dan ditanya lagi bila penerima data bertambah | Persetujuan harus spesifik |
| 8 | Alamat IP | Tidak dikirim ke platform dan tidak disimpan untuk analytics (hash pembatas checkout di `orders` tetap ada) | Meminimalkan data pribadi; pencocokan iklan sedikit berkurang, masih ada email, telepon, dan click ID |
| 9 | Atribusi sebelum memilih | Disimpan di tab itu saja, dihapus bila menolak | Tanpa ini sumber iklan hilang bila customer baru setuju di halaman kedua |
| 10 | Model atribusi | Sentuhan terakhir yang bukan kunjungan langsung, 90 hari | Paling umum dan mudah dijelaskan |
| 11 | Consent ditarik sebelum order dibayar | Tidak dikirim | Penarikan berlaku untuk pemrosesan sesudahnya |
| 12 | Refund | Hanya ke GA4, dan hanya untuk pembelian yang pernah dikirim | 16.3; mencegah nilai negatif tanpa pembelian |
| 13 | Penghapusan identitas pelacakan | 180 hari sesudah order | Cukup untuk refund yang wajar; tidak menunggu OD-12 karena bukan catatan transaksi |
| 14 | Laporan KPI di admin | Tidak di R1a | GA4 dan platform iklan sudah menampilkannya; Solva menyimpan UTM per order untuk laporan nanti |
| 15 | Urutan sesudah S11 | S2b (akun customer) → S2c (domain custom) → S2d (CMS dan gambar), sebelum go-live R1a | Urutan DEC-R1A-16; checklist SEO penuh membutuhkan S2c dan S2d |
| 16 | Customer menarik persetujuan dari perangkat lain | Lewat `/pesanan`, atau staf mencatatnya dari rincian order dengan alasan | Tanpa ini penarikan hanya berlaku di browser tempat ia menyetujui |
| 17 | Pixel yang cookie-nya terbaca antar-toko di subdomain platform | Cookie pihak pertamanya dimatikan; bila itu pun tidak cukup, Pixel itu hanya untuk domain custom (S2c) | Data pengunjung satu tenant tidak boleh terbaca tenant lain. Akibatnya pencocokan iklan di subdomain platform berkurang |

## 10. Acceptance test

| ID | Isi |
|---|---|
| AT-ANL-01 | Sebelum memilih, sesudah menutup banner, dan sesudah menolak: tidak ada permintaan ke domain platform, cookie pelacakan, `solva_attr`, atau `dataLayer`, di setiap jenis halaman; checkout tetap berfungsi penuh. Ketiga tombol setara [K] |
| AT-ANL-02 | Setuju sebagian hanya memuat tag kategorinya. Tag tidak dimuat bila pencatatan gagal. Penarikan menghapus cookie dan menghentikan tag kategorinya saja; penarikan yang gagal dicatat diulang dan tidak ditampilkan sebagai berhasil; batas laju tidak menolak penarikan. Tujuan baru menanyakan ulang; kategori tidak pernah tercentang lebih dulu [K] |
| AT-ANL-03 | Rute `/privasi/*` bekerja lewat Caddy. `consent_records`: append kecuali `withdrawn_at`, teks sesuai hash, isolasi storefront dan company, batas laju, versi atau hash lama ditolak, cookie yang diubah klien tidak dianggap persetujuan, dan bukti per order; Customer Support dapat mencatat penarikan [K] |
| AT-ANL-04 | Setiap event 16.3 (selain `sign_up`) terkirim sekali dengan parameter lengkap; `order_placed` tidak terulang saat halaman dibuka lagi; `purchase` tidak pernah dari browser; tidak ada tag di `/pesanan/akses/…` (termasuk jawaban 429 dan 502), halaman galat, dan admin; query tidak bocor ke platform; dua toko di domain induk yang sama tidak saling membaca cookie [K] |
| AT-ANL-05 | Atribusi: persetujuan per kolom, sentuhan terakhir (termasuk kampanye kedua sesudah setuju), path bertoken dan nilai mirip email tidak pernah tersimpan, nilai rusak atau galat database tidak menggagalkan checkout, dan checkout ulang dengan kunci yang sama tidak menulis lagi [K] |
| AT-ANL-06 | `purchase` satu kali per tujuan walau event diulang atau dua worker berjalan; nilai, pajak, ongkir, dan item benar, termasuk pembatalan baris sebelum `purchase` terkirim, kode unik, kelebihan bayar, dan late payment; order belum dibayar, manual, dan saldo awal tidak dikirim [K] |
| AT-ANL-07 | Tanpa persetujuan, sesudah penarikan (dari browser yang sama, dari `/pesanan` di perangkat lain, dan oleh staf), dan sesudah 180 hari: tidak dikirim dan identitas kosong. Tujuan yang ditambahkan sesudah persetujuan tidak menerima order itu. Payload tanpa penanda nama, alamat, email, telepon, atau IP mentah; log dan `last_error` tanpa secret [K] |
| AT-ANL-08 | Ulang, batas 24 jam, `EXPIRED`, 4xx, galat di badan respons, token ditolak, dan kunci enkripsi kosong. Platform diam: kedaluwarsa pesanan, email, dan tujuan tenant lain tidak tertunda [K] |
| AT-ANL-09 | Secret tidak pernah keluar lewat API, audit, atau ekspor; Marketing tidak dapat mengaktifkan modul server; baris lingkungan lain tidak dipakai; di luar production `test_event_code` wajib; perubahan pengaturan berlaku dalam 60 detik; tenant lain tidak terlihat [K] |
| AT-ANL-10 | `refund` hanya untuk pembelian yang terkirim, menunggu `purchase` yang `PENDING`, terbuka lagi bila `purchase` diulang, dengan nilai barang saja, dan tidak diulang sesudah habis waktu |
| AT-SEO-01 | Pemeriksaan §7.1 lulus di CI dan lewat `seo:qa`; Lighthouse dengan tag dan persetujuan tetap memenuhi target. Diukur ulang 2027-01-02 (S2d PR 2, laboratorium lokal, tanpa tag, foto sintetis 1600 px/577 KB): LCP beranda 0,8 detik, kategori 0,9 detik, produk 1,9 detik; CLS 0; TBT ≤ 50 ms. Diulang di staging dengan foto asli dan tag sebelum go-live (DEF-R1A-148) |

## 11. Urutan PR kode

1. Migration `0032_analytics`, pengaturan tujuan, aktivasi modul server, catatan dan ringkasan consent, audit, registry ekspor, dan layar SCR-035.
2. Dipecah dua: (a) banner, tag browser, data layer, dan cookie sumber kunjungan; (b) atribusi saat checkout serta bukti dan penarikan consent per order.
3. Antrean dan pengiriman server, uji kirim, status pengiriman, dan penghapusan identitas.
4. QA SEO, `seo:qa`, Lighthouse, dan panduan QA analytics.
