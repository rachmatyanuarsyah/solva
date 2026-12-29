# Kontrak R1a — 17 Analytics, consent, dan QA SEO (S11)

> Bagian dari kontrak slice R1a. Sumber perilaku: [Bagian 16](../../analytics.md), [3.1.19](../../requirements/19-analytics.md), [Bagian 15](../../seo.md), [security 12.4–12.5](../../security.md), [data-model 9.7](../../data-model.md), ADR-022, ADR-046, kontrak [`08`](08-erd-storefront.md), [`09`](09-kontrak-checkout.md), [`10` §7](10-kontrak-pembayaran.md), [`12`](12-kontrak-refund.md), dan [`16` §4](16-kontrak-audit-ekspor.md). FR: FR-136–FR-140. Bila kontrak ini bertentangan dengan Bagian 15 atau 16, Bagian itu yang berlaku kecuali disebut di sini sebagai DEF.
>
> Status: **menunggu persetujuan pemilik** (§9).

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

Modul **Analytics** memiliki `analytics_destinations`, `consent_records`, `order_attributions`, dan `analytics_deliveries`. Ia membaca Order, Payment, dan Refund lewat service modulnya. Checkout memanggilnya untuk menyimpan atribusi di transaksi order; kegagalan atribusi **tidak pernah** menggagalkan checkout: nilai yang tidak sah dibuang sebelum ditulis.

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
- Pengaturan pertama mewajibkan **URL kebijakan privasi** (`https`) toko. Tanpa itu tidak ada tujuan yang dapat diaktifkan, karena banner wajib menunjuk ke informasinya.
- Menyimpan mensyaratkan `storefront.manage`; membaca `analytics.read`. Setiap perubahan diaudit: tujuan, kolom yang berubah, dan status; tanpa nilai secret. Secret tidak ikut ekspor data.
- Modul `analytics.server_side` (default `DISABLED`, 3.1.1.7) menjadi `ACTIVE` saat tujuan server pertama diaktifkan, dan kembali `DISABLED` saat yang terakhir dimatikan. Saat `DISABLED`, tidak ada event server yang diantre; tag browser tetap menurut `browser_enabled`.
- Storefront internal order manual tidak dapat memiliki tujuan.

### 2.2 Pemisahan lingkungan [K]

- Worker dan storefront hanya memakai baris yang `environment`-nya sama dengan `DEPLOYMENT_ENV` proses itu. Database production yang dipulihkan ke staging karena itu tidak mengirim apa pun ke akun production.
- Di luar production, Meta dan TikTok wajib `test_event_code` dan mengirimkannya; di production kode itu ditolak kecuali lewat "Uji kirim" (§6).
- Id yang sama dengan baris lingkungan lain tidak dapat dideteksi lintas database; checklist QA (§7.2) memeriksanya.

## 3. Consent

### 3.1 Dasar

UU 27/2022 dan **PP 33/2026** (berlaku 16 Januari 2027) mensyaratkan persetujuan yang bebas, sadar, spesifik, dan tidak ambigu; informasi sebelum persetujuan; layanan yang tidak dikurangi bila ditolak; bukti; serta penghentian paling lambat 3 × 24 jam dan pemberitahuan sesudah penarikan (Pasal 32–36 dan 92). Kontrak ini mengikuti ringkasan pasal itu; **tinjauan legal tetap diperlukan sebelum go-live** (OD-16, DEF-R1A-141), termasuk soal data yang dikirim ke penerima di luar negeri.

### 3.2 Banner

- Tampil bila storefront punya minimal satu tujuan aktif dan pengunjung belum memilih untuk versi yang berlaku. Tanpa tujuan aktif: tanpa banner dan tanpa cookie baru.
- Kategori: **Diperlukan** (selalu aktif, hanya dijelaskan), **Analytics** (Google Analytics), **Pemasaran** (Meta, TikTok, dan sinyal iklan Google). Kategori tanpa tujuan aktif tidak ditampilkan.
- Tiga tombol sejajar dengan tampilan yang sama kuat: "Tolak semua", "Atur", "Terima semua". Tidak ada pilihan yang sudah tercentang. Menutup atau mengabaikan banner bukan persetujuan [K].
- Isi: tujuan setiap kategori, nama penerima datanya, tautan kebijakan privasi toko, dan cara mengubah pilihan.
- Tautan **"Pengaturan privasi"** di kaki setiap halaman membuka pilihan itu lagi, juga sesudah menolak. Mengubah pilihan sama mudahnya dengan memberi.
- Dirender di browser, karena HTML-nya di-cache bersama. Posisinya melayang di bawah, sehingga tidak menggeser isi (NFR-005), tidak menutup tombol bayar, dapat dipakai dengan keyboard, dan tidak mengunci fokus.
- Menolak tidak mengurangi fungsi apa pun [K].

### 3.3 Catatan

- Pilihan disimpan di cookie pihak pertama `solva_consent` (versi, id subjek acak, pilihan; 12 bulan) dan di `consent_records` lewat `analytics.consent.record`. Sesudah 12 bulan ditanya lagi.
- `consent_records`: storefront, `subject_ref` (UUID acak, bukan id perangkat checkout), kategori, `policy_version`, `notice_hash` (SHA-256 teks yang ditampilkan), `granted_at`, `withdrawn_at`. Teksnya disimpan sekali per hash di `consent_notices`, supaya bukti dapat ditunjukkan. Pilihan baru menutup baris lama dan menambah baris; baris lama tidak diubah selain `withdrawn_at`. Penolakan juga dicatat.
- `policy_version` naik otomatis saat penerima bertambah atau teks banner berubah, sehingga persetujuan untuk Meta tidak berlaku untuk TikTok yang ditambahkan kemudian [K]. Mengurangi penerima tidak menanyakan ulang.
- Tag baru dimuat sesudah server menjawab bahwa catatannya tersimpan. Bila gagal, banner tetap tampil.
- Tanpa IP, email, atau id customer di catatan ini. Batas laju per alamat klien: 30 per 10 menit.

### 3.4 Penarikan

- Berlaku seketika di browser: tag tidak dimuat lagi, sinyal Google menjadi `denied`, dan cookie `_ga*`, `_fbp`, `_fbc`, `_ttp`, serta `solva_attr` dihapus. Halaman menampilkan "Pelacakan sudah dihentikan".
- Di server: setiap pengiriman membaca catatan **terbaru** milik subjek order itu, bukan salinan saat checkout. Order yang belum dibayar saat consent ditarik tidak dikirim [K].
- Data yang sudah terkirim tidak dapat ditarik dari platform; teks penarikan menyebutkannya.

### 3.5 Google Consent Mode

Memakai mode **basic**: tag Google tidak dimuat sebelum ada persetujuan, dan tidak ada ping tanpa cookie (§9 #2). `analytics_storage` mengikuti kategori Analytics; `ad_storage`, `ad_user_data`, dan `ad_personalization` mengikuti Pemasaran. 16.5 "GA4 mengikuti Consent Mode" dibaca begini: tanpa persetujuan Analytics, GA4 tidak menerima apa pun, dari browser maupun server.

## 4. Browser

### 4.1 Tag

- Dimuat storefront sendiri sesudah persetujuan dan sesudah halaman selesai dimuat: `gtag.js`, Meta Pixel, dan TikTok Pixel. `window.dataLayer` tetap diisi menurut 16.3.
- Pengumpulan otomatis dimatikan sejauh API-nya mengizinkan: event otomatis dan pencocokan lanjutan Meta, serta pencocokan otomatis TikTok. Pengaturan di sisi akun platform (misalnya *enhanced measurement* GA4) diperiksa lewat checklist (§7.2).
- **Tidak ada tag** di `/pesanan/akses/…`, karena URL-nya memuat token [K], di admin, dan di halaman galat.
- Alamat yang dilaporkan ke platform hanya origin dan path, ditambah parameter kampanye; query lain dibuang.

### 4.2 Event

Event dan parameter mengikuti 16.3, dengan kepastian berikut:

| Event | Pemicu | `event_id` |
|---|---|---|
| `view_item_list` | Kategori dan pencarian tampil; paling banyak 50 item | acak |
| `view_item` | Produk tampil; ganti varian mengirim lagi | acak |
| `search` | Pencarian halaman pertama. Istilah yang memuat `@` atau 7 digit berurutan diganti `[disembunyikan]` | acak |
| `add_to_cart` | Sesudah server menyimpan penambahan; hanya selisih jumlah yang bertambah | acak |
| `begin_checkout` | `/checkout` dibuka, sekali per keranjang per sesi tab | acak |
| `order_placed` | Sekali, tepat sesudah checkout berhasil; membuka ulang `/pesanan` tidak mengirim lagi | `order_placed:<nomor>` |

- `purchase` tidak pernah dikirim dari browser [K].
- Nama platform mengikuti 16.3; `purchase` di TikTok = **`Purchase`** (nama baru untuk `CompletePayment`, diperiksa 2026-12-29).
- Event yang terjadi sebelum persetujuan tidak disimpan dan tidak dikirim belakangan, kecuali event halaman yang sedang terbuka saat pengunjung menyetujui.
- Kegagalan memuat atau menjalankan tag tidak mengganggu halaman.

### 4.3 Atribusi

- Saat mendarat, browser membaca `utm_*`, `gclid`, `fbclid`, `ttclid`, path, dan **host** perujuk. Sebelum memilih, nilainya hanya di `sessionStorage` tab itu dan tidak dikirim ke mana pun. Sesudah setuju dipindah ke cookie `solva_attr` (90 hari); sesudah menolak dihapus.
- UTM, path, dan host perujuk memerlukan persetujuan Analytics **atau** Pemasaran; click ID memerlukan Pemasaran.
- Kunjungan berparameter kampanye mengganti nilai lama seluruhnya; kunjungan langsung tidak mengubahnya (sentuhan terakhir bukan langsung).
- Saat checkout, storefront meneruskan `solva_attr`, `solva_consent`, `_ga`, `_ga_<id>`, `_fbp`, `_fbc`, `_ttp`, dan user agent ke `order.checkout` di kolom terpisah, di luar hash idempotency. API memvalidasi bentuk dan panjangnya dan membuang yang tidak sah atau tidak disetujui.
- `order_attributions` ditulis di transaksi order, satu baris per order storefront: kolom data-model 9.7 ditambah `subject_ref`, `ga_client_id`, dan `ga_session_id`. Tanpa persetujuan, barisnya hanya memuat keadaan consent. `client_ip_hash` tidak diisi, karena hash checkout sudah ada di `orders` dan tidak dapat dipakai platform (DEF-R1A-142).

## 5. Server

### 5.1 Antrean

- Consumer `payment.paid` dan `refund.paid` menulis `analytics_deliveries`, satu baris per tujuan server yang aktif, unik `(event_id, destination)` per company. Payload **tidak disimpan**; disusun saat mengirim.
- `event_id` = `purchase:<nomor order>` dan `refund:<id refund>`.
- Status: `PENDING` → `SENT`, `SKIPPED` (dengan alasan), atau `FAILED`. Alasan: `NO_CONSENT`, `WITHDRAWN`, `NO_IDENTIFIER`, `NOT_APPLICABLE`, `DISABLED`, `WRONG_ENVIRONMENT`.
- Job worker setiap 30 detik di loop utama dengan sewa per baris seperti notifikasi (`10` §7.1), di luar transaksi, batas 10 detik per panggilan, satu event per permintaan.
- Ulang 5 kali: 1, 5, dan 30 menit, 2 jam, lalu 12 jam; semuanya di dalam 24 jam. Sesudah itu `FAILED`. Batas platform lebih longgar: GA4 72 jam, Meta 7 hari. Galat jaringan, 408, 429, dan 5xx diulang; 4xx lain langsung `FAILED`. Token yang ditolak menandai tujuannya "bermasalah" dan tampil di admin.
- GA4 menjawab 2xx walau payload-nya salah, jadi `SENT` berarti **diterima, belum tentu tercatat**. Layar menuliskannya begitu; kebenaran bentuknya diuji lewat server validasi GA4 di "Uji kirim".

### 5.2 Siapa yang dikirim

| Tujuan | Syarat |
|---|---|
| GA4 | Persetujuan Analytics masih berlaku dan `ga_client_id` ada. `consent.ad_user_data` dan `ad_personalization` mengikuti Pemasaran |
| Meta, TikTok | Persetujuan Pemasaran masih berlaku |

- Order manual dan order saldo awal tidak punya consent, jadi tidak pernah dikirim. Late payment yang dipulihkan dikirim, karena menghasilkan `payment.paid`; yang ditutup dengan refund tidak.
- **Akibatnya, `purchase` di platform lebih sedikit daripada penjualan sebenarnya.** ROAS dari platform hanya mencakup customer yang setuju; angka penjualan yang benar tetap di Solva.

### 5.3 `purchase`

- `value` = nilai barang sesudah diskon termasuk PPN, tanpa ongkir dan kode unik; `shipping`, `tax`, dan `items[]` menurut 16.3, dari baris order dikurangi jumlah yang dibatalkan sebelum lunas. Kelebihan bayar tidak menambah `value`.
- Waktu event = `paid_at`, bukan waktu checkout.
- **Meta dan TikTok:** email dan telepon order di-normalisasi (huruf kecil tanpa spasi; `62…` tanpa `+`; TikTok memakai bentuk yang diminta dokumennya) lalu di-hash SHA-256; click ID, cookie platform, dan user agent apa adanya; `action_source` = web; URL = beranda storefront. **Alamat IP tidak dikirim** (§9 #8).
- **GA4:** tanpa email dan telepon.
- Nama, alamat, dan isi catatan tidak pernah dikirim [K].
- Token Meta dan TikTok dikirim di header atau badan permintaan. `api_secret` GA4 hanya dapat lewat query, jadi URL permintaan tidak pernah masuk log atau `last_error` [K].

### 5.4 `refund`

Hanya ke GA4 (16.3), dan hanya bila `purchase` order itu `SENT` ke GA4 serta alasannya `ORDER_CANCELLED` atau `LINE_CANCELLED`; selain itu `NOT_APPLICABLE`, karena nilainya memang tidak pernah dihitung sebagai pembelian. `value` = porsi barang; `items[]` hanya untuk `LINE_CANCELLED`.

### 5.5 Penghapusan identitas

Job harian mengosongkan click ID, cookie platform, `ga_client_id`, `ga_session_id`, dan user agent **180 hari** sesudah order dibuat, atau segera sesudah consent ditarik. UTM, path, dan host perujuk tetap, karena tidak menunjuk orang. Refund sesudah itu menjadi `NO_IDENTIFIER`. `consent_records` disimpan sebagai bukti sampai OD-12 diputuskan.

## 6. Procedure dan layar

| Procedure | Permission |
|---|---|
| `storefront.context.get` (ditambah id publik, kategori, versi, dan teks banner) | Publik |
| `analytics.consent.record` | Publik; Host menentukan storefront |
| `analytics.settings.get` | `analytics.read` |
| `analytics.settings.update`, `analytics.settings.testSend` | `storefront.manage`; `idempotencyKey` untuk update |
| `analytics.delivery.list` (ringkasan 7 hari dan daftar gagal), `analytics.delivery.retry` | `analytics.read`; ulang perlu `storefront.manage` |
| `analytics.consent.summary` (jumlah setuju dan menolak per kategori), `analytics.consent.forOrder` (bukti satu order) | `analytics.consent.read` |

- **SCR-032**, banner di storefront (§3.2).
- **SCR-035**, layar baru "Analytics": pengaturan per storefront, "Uji kirim", jumlah terkirim, dilewati, dan gagal beserta alasannya, dan ringkasan consent.
- **SCR-012**, rincian order: sumber kunjungan (UTM dan host perujuk) untuk pemegang `analytics.read`.
- "Uji kirim" memakai data sintetis: GA4 lewat server validasi, tanpa masuk laporan; Meta dan TikTok dengan `test_event_code` yang diketik saat itu.
- Ekspor data (`16` §4): UTM, path, dan host perujuk masuk jenis "Order"; kolom lain, `consent_records`, dan `analytics_destinations` tidak ikut.

## 7. QA

### 7.1 SEO (15.5)

- Butir yang dapat diperiksa mesin menjadi uji: isi HTML tanpa JavaScript, title, deskripsi, canonical, JSON-LD beserta kolom wajibnya, stok 0, perubahan slug satu langkah, produk dihapus, `sitemap.xml` hanya berisi URL 200 yang boleh di-index, `robots.txt`, dan `noindex`.
- Skrip `seo:qa <origin>` menjalankan pemeriksaan yang sama terhadap staging, tanpa menulis data.
- **Lighthouse mobile** untuk beranda, kategori, dan produk, dengan dan tanpa tag, dicatat di PR. Target laboratorium: LCP < 2,5 dtk, CLS < 0,1, dan TBT < 200 ms sebagai pengganti INP, yang hanya dapat diukur dari pengunjung nyata (DEF-R1A-143).
- Ditunda: artikel, WebP/AVIF, dan ukuran gambar (S2d); domain custom (S2c). Checklist penuh dijalankan sebelum go-live.
- Rich Results Test, validator sitemap, dan Search Console memerlukan situs yang dapat diakses publik, jadi dikerjakan pemilik di staging.

### 7.2 Analytics (16.6)

Panduan QA di `docs/integrations/`: DebugView, Test Events Meta, dan uji TikTok; setiap event 16.3 terlihat sekali dengan parameter lengkap; `purchase` tidak muncul untuk order yang belum dibayar; id staging berbeda dari production; pengumpulan otomatis di akun platform mati. Akun dan token dibuat pemilik; agen hanya menguji terhadap server tiruan.

## 8. Data dan keamanan

- Migration `0032_analytics`: `analytics_destinations`, `consent_notices`, `consent_records`, `order_attributions`, `analytics_deliveries`. RLS `FORCE`, FK komposit, grant per kolom; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.
- `INTEGRATION_SECRET_KEY` (32 byte, base64) di api dan worker. Kosong: layar menolak menyimpan secret dan worker melewati pengiriman server dengan galat saat mulai; api, checkout, dan job lain tetap berjalan. Mengganti kunci mengharuskan token diisi ulang.
- `payment.paid` tidak pernah menunggu analytics.
- Uji memakai server HTTP tiruan; tidak ada panggilan ke platform dari CI.

## 9. Keputusan yang perlu persetujuan pemilik

| # | Aturan | Usulan | Alasan |
|---|---|---|---|
| 1 | Pengunjung yang belum memilih atau menolak | Tidak dilacak sama sekali, termasuk GA4 | Persetujuan harus eksplisit. Akibatnya jumlah kunjungan di GA4 lebih kecil dari sebenarnya |
| 2 | Google Consent Mode | **Basic**. Pilihan lain: advanced, yang mengirim ping tanpa cookie ke Google sebelum ada persetujuan | Lebih aman secara hukum; yang hilang adalah perkiraan konversi yang lebih rinci dari Google |
| 3 | Google Tag Manager | Tidak di R1a; tag dimuat Solva sendiri | GTM menjalankan skrip apa pun di halaman checkout dan dapat mengirim `purchase` atau data pribadi di luar aturan ini |
| 4 | Tempat kredensial | Per storefront di database, terenkripsi, diisi lewat admin | 16.6 meminta per storefront; satu kredensial di env akan mencampur data semua tenant |
| 5 | Siapa mengaturnya | Pemegang `storefront.manage`: Owner, Tenant Administrator, dan Marketing / Content Editor | Sama dengan pengatur storefront; perubahan diaudit |
| 6 | URL kebijakan privasi | Wajib sebelum tujuan pertama aktif | Tanpa informasi, persetujuannya tidak sah. **Pekerjaan pemilik:** menyiapkan halamannya |
| 7 | Umur pilihan | 12 bulan, dan ditanya lagi bila penerima data bertambah | Persetujuan harus spesifik |
| 8 | Alamat IP | Tidak dikirim ke platform dan tidak disimpan | Meminimalkan data pribadi; pencocokan iklan sedikit berkurang, masih ada email, telepon, dan click ID |
| 9 | Atribusi sebelum memilih | Disimpan di tab itu saja, dihapus bila menolak | Tanpa ini sumber iklan hilang bila customer baru setuju di halaman kedua |
| 10 | Model atribusi | Sentuhan terakhir yang bukan kunjungan langsung, 90 hari | Paling umum dan mudah dijelaskan |
| 11 | Consent ditarik sebelum order dibayar | Tidak dikirim | Penarikan berlaku untuk pemrosesan sesudahnya |
| 12 | Refund | Hanya ke GA4, dan hanya untuk pembelian yang pernah dikirim | 16.3; mencegah nilai negatif tanpa pembelian |
| 13 | Penghapusan identitas pelacakan | 180 hari sesudah order | Cukup untuk refund yang wajar; tidak menunggu OD-12 karena bukan catatan transaksi |
| 14 | Laporan KPI di admin | Tidak di R1a | GA4 dan platform iklan sudah menampilkannya; Solva menyimpan UTM per order untuk laporan nanti |
| 15 | Urutan sesudah S11 | S2b (akun customer) → S2c (domain custom) → S2d (CMS dan gambar), sebelum go-live R1a | Urutan DEC-R1A-16; checklist SEO penuh membutuhkan S2c dan S2d |

## 10. Acceptance test

| ID | Isi |
|---|---|
| AT-ANL-01 | Sebelum memilih dan sesudah menolak: tidak ada permintaan ke domain platform, cookie pelacakan, atau `solva_attr`, di setiap jenis halaman; checkout tetap berfungsi penuh [K] |
| AT-ANL-02 | Setuju sebagian hanya memuat tag kategorinya. Tag tidak dimuat bila pencatatan gagal. Penarikan menghapus cookie dan menghentikan tag; tujuan baru menanyakan ulang; kategori tidak pernah tercentang lebih dulu [K] |
| AT-ANL-03 | `consent_records`: append kecuali `withdrawn_at`, teks sesuai hash, isolasi storefront dan company, batas laju, dan bukti per order [K] |
| AT-ANL-04 | Setiap event 16.3 (selain `sign_up`) terkirim sekali dengan parameter lengkap; `order_placed` tidak terulang saat halaman dibuka lagi; `purchase` tidak pernah dari browser; tidak ada tag di `/pesanan/akses/…` [K] |
| AT-ANL-05 | Atribusi: persetujuan per kolom, sentuhan terakhir, nilai rusak atau terlalu panjang tidak menggagalkan checkout, dan checkout ulang dengan kunci yang sama tidak menulis lagi |
| AT-ANL-06 | `purchase` satu kali per tujuan walau event diulang atau dua worker berjalan; nilai, pajak, ongkir, dan item benar, termasuk pembatalan sebagian, kode unik, kelebihan bayar, dan late payment; order belum dibayar, manual, dan saldo awal tidak dikirim [K] |
| AT-ANL-07 | Tanpa persetujuan, sesudah penarikan, dan sesudah 180 hari: tidak dikirim dan identitas kosong. Payload tanpa penanda nama, alamat, email, telepon, atau IP mentah; log dan `last_error` tanpa secret [K] |
| AT-ANL-08 | Ulang, batas 24 jam, 4xx, token ditolak, platform diam, dan kunci enkripsi kosong; pembayaran dan job lain tidak terganggu |
| AT-ANL-09 | Secret tidak pernah keluar lewat API, audit, atau ekspor; baris lingkungan lain tidak dipakai; di luar production `test_event_code` wajib; tenant lain tidak terlihat [K] |
| AT-ANL-10 | `refund` hanya untuk pembelian yang terkirim, dengan nilai barang saja |
| AT-SEO-01 | Pemeriksaan §7.1 lulus di CI dan lewat `seo:qa`; Lighthouse dengan tag dan persetujuan tetap memenuhi target |

## 11. Urutan PR kode

1. Migration `0032_analytics`, pengaturan tujuan, catatan consent, audit, registry ekspor, dan layar SCR-035.
2. Banner, tag browser, data layer, dan atribusi saat checkout.
3. Antrean dan pengiriman server, uji kirim, status pengiriman, dan penghapusan identitas.
4. QA SEO, `seo:qa`, Lighthouse, dan panduan QA analytics.
