# Kontrak R1a — 18 Akun customer (S2b)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3](../../requirements/03-storefront-customer.md), [3.1.17](../../requirements/17-notifikasi.md), [security 12](../../security.md), [data-model 9.3](../../data-model.md), ADR-028, ADR-045–047, kontrak [`08`](08-erd-storefront.md), [`09`](09-kontrak-checkout.md), [`10`](10-kontrak-pembayaran.md), dan [`17`](17-kontrak-analytics.md). FR: FR-025, FR-026 (klaim), FR-028, FR-030, dan `sign_up` dari FR-136.
>
> Status: **draf, menunggu persetujuan pemilik** atas §10.

## 0. Lingkup

| Bagian | S2b | Lain |
|---|---|---|
| Daftar, aktivasi lewat email, masuk, keluar, lupa password | ✔ | |
| Profil (nama, telepon), ganti password, alamat tersimpan | ✔ | |
| Cart akun dan penggabungan saat masuk | ✔ | |
| Checkout sebagai customer dan batas order belum lunas (FR-028) | ✔ | |
| Daftar dan rincian pesanan, unggah bukti, batal, pelacakan dari akun | ✔ | |
| Klaim pesanan tamu | ✔ | |
| Event `sign_up` | ✔ | |
| Ganti email, hapus akun, dan salinan data pribadi | | R1b, bersama FR-032 (§10 #11) |
| Pengajuan retur | | R1b (FR-031) |
| Masuk dengan Google atau nomor WhatsApp, MFA customer | | Tidak di R1a |
| Layar admin daftar customer | | Tidak di R1a; staf melihat customer dari rincian order |

Belanja sebagai tamu tidak berubah. Akun tidak pernah diwajibkan, kecuali toko mematikan `checkout.guest.enabled`.

## 1. Modul

Modul **Customer** memiliki `customer_accounts`, `customer_credentials`, `customer_addresses`, `customer_access_requests`, dan `carts`. Sesinya disimpan di `sessions` milik Identity dengan `audience = CUSTOMER` (ADR-028), lewat service Identity. Order dan Payment tetap pemilik datanya; akun hanya menjadi cara kedua membuktikan akses, di samping token order (§6).

## 2. Data (migration `0035`)

| Tabel | Perubahan |
|---|---|
| `customer_accounts` | `kind` boleh `REGISTERED`; `activated_at`. `REGISTERED` ⇔ `activated_at` terisi dan ada satu baris `customer_credentials`. `app_rw` mendapat UPDATE hanya untuk `full_name`, `phone`, `kind`, `activated_at`, `updated_at`. `email_normalized` tidak dapat diubah |
| `customer_credentials` (baru) | `customer_account_id` unik, `password_hash` (Argon2id, parameter sama dengan staf), `password_changed_at` |
| `customer_addresses` (baru) | Kolom sama dengan alamat checkout (`09` §4.1) ditambah `label` dan `is_default`; paling banyak 10 per akun dan satu default (dijaga database) |
| `customer_access_requests` (baru) | Permintaan daftar atau lupa password: `storefront_id`, `purpose` (`REGISTER`, `RESET`), `email_normalized`, `token_hash`, `expires_at`, `used_at`. Dihapus job harian 7 hari sesudah dibuat |
| `sessions` | `user_id` boleh NULL; kolom baru `customer_account_id` dengan FK komposit. CHECK: `CUSTOMER` mengisi `customer_account_id` saja, `STAFF` dan `PLATFORM` mengisi `user_id` saja [K] (DEF-R1A-149) |
| `carts` | Satu cart `ACTIVE` per `(storefront_id, customer_account_id)`; `token_hash` boleh NULL hanya untuk cart akun |
| `orders` | `account_linked_at`: kapan order masuk ke akun. Diisi saat checkout sebagai customer atau saat klaim, sekali, dan tidak dapat dikosongkan |

- Semua tabel baru: RLS `FORCE`, FK komposit, grant per kolom. **Tanpa** `SECURITY DEFINER`, `BYPASSRLS`, atau permission baru: tenant, company, dan storefront selalu diketahui dari `Host` sebelum sesi dibaca, jadi sesi customer dibaca di bawah RLS biasa dan `auth_find_session` tidak dipakai maupun diubah.
- Kredensial customer ditulis `app_rw`, berbeda dari kredensial staf yang hanya ditulis `app_auth`. Password customer tidak memberi hak di admin, dan penulisannya harus satu transaksi dengan akun, sesi, dan cart di bawah RLS tenant.
- Ekspor data: alamat tersimpan masuk jenis "Customer"; kredensial, permintaan akses, dan sesi tidak pernah diekspor [K].

## 3. Daftar, aktivasi, dan lupa password

### 3.1 Satu alur untuk keduanya

1. Pengunjung mengisi **email saja** di `/akun/daftar` atau `/akun/lupa-password`.
2. Server menyimpan satu `customer_access_requests` dan event outbox berisi id-nya, lalu selalu menjawab: "Bila email ini dapat dipakai, kami mengirim tautannya. Periksa kotak masuk dan spam."
3. Worker menentukan isi emailnya:

| Permintaan | Email sudah punya akun | Belum punya akun (termasuk pernah belanja sebagai tamu) |
|---|---|---|
| Daftar | Pemberitahuan bahwa akunnya sudah ada, dengan tautan atur password baru (60 menit) | Tautan aktivasi (24 jam) |
| Lupa password | Tautan atur password baru (60 menit) | Tidak ada email |

4. Tautan membuka form nama, telepon (opsional), dan password untuk aktivasi, atau password saja untuk atur ulang. Sesudah disimpan, customer langsung masuk.

- **Password dibuat sesudah email terbukti, bukan saat mendaftar** [K] (DEF-R1A-150). Bila password diisi di awal, orang lain dapat mendaftarkan email korban dengan password pilihannya, menunggu korban menekan tautan verifikasi, lalu masuk ke akun korban.
- Jawaban, status HTTP, dan pekerjaan di server sama untuk setiap email, sehingga keberadaan akun tidak dapat ditebak [K]. Yang memeriksa keberadaan akun hanya worker.
- `customer_accounts` baru dibuat, atau record `GUEST` dinaikkan menjadi `REGISTERED`, saat password disimpan. Nama dan telepon lama dari belanja tamu ditimpa isian pemilik email.

### 3.2 Token

- Token = `base64url(HMAC-SHA256(ORDER_ACCESS_TOKEN_KEY, "customer-access:{tenant_id}:{id permintaan}"))`; database hanya menyimpan SHA-256-nya. Awalan itu memisahkannya dari token order. Tidak ada secret baru. Token tidak pernah masuk outbox, `notification_deliveries`, atau log [K].
- Sekali pakai. Menyimpan password mematikan semua permintaan lain untuk email itu.
- Membuka tautan **tidak** menghabiskannya, karena pemindai email membuka tautan lebih dulu; yang menghabiskannya hanya menyimpan form.
- `GET /akun/akses/<token>` memeriksa token, menulis cookie `solva_akses` (`httpOnly`, 60 menit, `Path=/akun`), lalu 303 ke `/akun/password`. Token yang salah, kedaluwarsa, atau sudah dipakai → halaman 404 yang sama dengan tautan minta ulang. Aturannya sama dengan `/pesanan/akses/…` (`10` §7.2): hanya bentuk kanonik, `no-store`, `no-referrer`, tanpa tag analytics, tidak pernah direkam atribusi, dan disaring dari log Caddy [K].
- Form menampilkan email yang akan diaktifkan, supaya orang yang menerima tautan milik orang lain menyadarinya.

### 3.3 Password

- 10–128 karakter, tanpa aturan huruf besar, angka, atau simbol. Ditolak bila termasuk daftar password umum, atau sama dengan email atau nama toko. Karakter apa pun boleh, termasuk spasi; Unicode dinormalisasi NFC.
- Argon2id di luar transaksi database. Paling banyak 4 perhitungan bersamaan per proses api (±19 MiB per perhitungan); selebihnya mengantre paling lama 5 detik, lalu `RATE_LIMITED`.

## 4. Masuk dan sesi

- `/akun/masuk`: email dan password. Email tidak dikenal, belum aktif, dan password salah menghasilkan jawaban dan waktu kerja yang sama [K].
- Sesi: token acak 32 byte, hanya SHA-256-nya yang disimpan; cookie `solva_cust` (`httpOnly`, `Secure`, `SameSite=Lax`, tanpa `Domain`, sehingga hanya terbaca toko itu); **30 hari** sejak masuk (ADR-028). Setiap masuk membuat token baru.
- Setiap permintaan memeriksa sesi belum dicabut, belum kedaluwarsa, `audience = CUSTOMER`, dan `storefront_id` sama dengan storefront dari `Host` [K]. Sesi customer tidak pernah diterima procedure staf, dan sebaliknya [K].
- Akun berlaku untuk satu company: di dua toko milik company yang sama, email dan password-nya sama, tetapi masuk dilakukan per toko.
- Keluar mencabut sesi itu. Atur ulang password mencabut **semua** sesi akun; ganti password mencabut semua sesi selain yang sedang dipakai [K]. Keduanya mengirim email "Password Anda diubah" tanpa tautan masuk.
- Ganti password meminta password lama.
- CSRF: form hanya diterima dari Origin toko itu (`08`, sudah ada) dan `SameSite=Lax`.

### 4.1 Batas laju

| Bucket | Batas |
|---|---|
| `storefront.account.login` per email dan alamat klien | 10 / 5 menit |
| `storefront.account.login.email` per email | 50 / jam |
| `storefront.account.ip` (masuk, minta tautan, simpan password) per alamat klien | 60 / 10 menit |
| Email akses per alamat email | 3 / jam dan 10 / hari, dihitung dari `customer_access_requests`, jadi tahan restart |

- Batas pertama memakai pasangan email dan alamat, supaya orang yang hanya mengetahui email korban tidak dapat dengan mudah mengunci korban. Saat batas per email tercapai, "Lupa password" tetap berfungsi. Akun tidak pernah dikunci permanen.
- Permintaan email yang melewati batasnya mendapat jawaban sukses yang sama, tetapi tidak ada email yang dikirim.
- Bucket di memori proses, sama dengan ADR-045–047.

### 4.2 HTML bersama

Halaman publik di-cache bersama (`08` §5), jadi **tidak pernah** memuat nama customer atau keadaan masuk [K]. Header selalu menampilkan satu tautan "Akun" ke `/akun`; server mengarahkannya ke halaman masuk atau ringkasan akun. `/akun` dan semua halaman di bawahnya masuk daftar halaman pribadi: `no-store`, tidak di-cache, `noindex`.

## 5. Cart

- Saat masuk, cart akun dibaca dari sesi, bukan dari cookie. Beberapa perangkat karena itu melihat cart yang sama.
- **Penggabungan** terjadi sekali, di transaksi yang membuat sesi: isi cart tamu dipindahkan ke cart akun, cart tamu dihapus, dan cookie `solva_cart` dihapus. SKU yang ada di keduanya memakai **jumlah terbesar**, bukan penjumlahan, supaya masuk berulang tidak menggandakan isi. Lewat 50 baris, baris tamu yang berlebih dibuang dan customer diberi tahu.
- Sesudah keluar, browser memulai cart kosong; cart akun tetap tersimpan. Cart akun kedaluwarsa 30 hari sesudah perubahan terakhir, sama dengan cart tamu.
- Cart akun tidak pernah dapat dibuka dengan token [K].

## 6. Pesanan

### 6.1 Checkout sebagai customer

Alur `09` §4.2 tetap, dengan perbedaan berikut:

| Aturan | Tamu | Customer yang masuk |
|---|---|---|
| Email | Diisi | Email akun; tidak dapat diganti di checkout [K] |
| Nama, telepon, alamat | Diisi | Terisi dari akun, dapat diubah untuk pesanan itu; "Simpan alamat ini" opsional |
| Order belum lunas | Per email, perangkat, dan IP | `checkout.customer.max_unpaid_orders` (3) per akun, dihitung dari order `PLACED` yang sudah masuk ke akun itu, dengan advisory lock per akun |
| Batas waktu bayar | `checkout.guest.payment_deadline_hours` (6 jam) | `payments.manual_transfer.deadline_hours` (24 jam) |
| Jumlah per SKU | `checkout.guest.max_qty_per_sku` | Tidak dibatasi |
| Captcha | Menurut `checkout.guest.captcha` | Tidak ada; email sudah terbukti |
| `checkout.guest.enabled` = `false` | Ditolak, diarahkan masuk atau mendaftar | Tetap berjalan |

- Order tamu dengan email yang sama tetapi belum diklaim **tidak** dihitung ke batas akun, supaya orang lain tidak dapat menghabiskan batas milik customer [K].
- Hash perangkat dan IP tetap disimpan, sehingga batas tamu di perangkat yang sama tetap menghitungnya.
- Id akun masuk ke hash idempotency. Sesi yang berakhir di tengah checkout menghasilkan `UNAUTHORIZED` dan cart tetap utuh; pesanan tidak pernah diam-diam menjadi pesanan tamu.
- Tamu yang memakai email milik akun terdaftar tetap dapat checkout, tanpa pemberitahuan apa pun tentang akun itu [K].

### 6.2 Daftar dan rincian

- `/akun/pesanan` memuat order storefront ini yang `account_linked_at`-nya terisi milik akun itu, terbaru dulu, 20 per halaman. Order manual oleh staf tidak tampil, karena tercatat di storefront internal (§10 #12).
- `/akun/pesanan/<nomor>` menampilkan isi yang sama dengan `/pesanan`: status, instruksi bayar, unggah bukti, batal, pengiriman, refund, dan privasi. Email, telepon, dan nama tetap disamarkan seperti di `/pesanan`.
- Aksinya memakai fungsi domain yang sama dengan jalur tamu; yang berbeda hanya bukti aksesnya: token order, **atau** sesi customer dan nomor order. Order milik akun lain, storefront lain, dan nomor yang tidak ada mendapat 404 yang sama [K].
- Pencabutan token order oleh staf tidak menutup akses dari akun.

### 6.3 Klaim pesanan tamu

- `/akun/pesanan` menampilkan "Ada pesanan tamu dengan email ini" bila ada order storefront ini dengan email yang sama dan belum masuk ke akun mana pun: nomor, tanggal, dan total. Customer memilih mana yang ditambahkan. **Tidak otomatis**, karena pesanan itu dapat dibuat orang yang salah mengetik email.
- Klaim mengisi `account_linked_at`, diaudit dengan pelaku `CUSTOMER`, dan tidak dapat dibatalkan customer.
- **Token order tidak dicabut saat klaim** (§10 #5; mengganti `09` §3.3). Tautan di email lama dan baru tetap berfungsi, dan pembeli yang salah mengetik email tidak kehilangan akses ke pesanan yang belum dibayarnya.

## 7. Email

Memakai modul notifikasi (`10` §7.1) dengan tiga template baru, tanpa promosi:

| `template_key` | Pemicu |
|---|---|
| `customer_activate` | Permintaan daftar, belum ada akun |
| `customer_reset_password` | Lupa password; juga pendaftaran ulang email yang sudah punya akun, dengan kalimat pembuka yang berbeda |
| `customer_password_changed` | Password diatur ulang atau diganti |

- `recipient_ref` untuk permintaan akses = `access:<id permintaan>:<hash alamat>`, karena customer-nya mungkin belum ada.
- Email yang percobaan ulangnya jatuh sesudah token kedaluwarsa berakhir `FAILED` (`EXPIRED`) tanpa dikirim.
- Tautan memakai domain primer storefront tempat permintaan dibuat.

## 8. Procedure, rute, audit, dan analytics

Procedure bernama `storefront.account.*`, karena domain toko hanya meneruskan awalan `storefront.` (DEF-R1A-151). Yang memerlukan sesi memakai `customerProcedure`; token sesi dikirim storefront di header `Authorization`, tidak di input, sehingga tidak ikut tercatat bersama input.

| Procedure | Akses |
|---|---|
| `.requestAccess` (`purpose`, `email`) | Publik |
| `.accessInfo` (tujuan dan email dari token), `.setPassword` | Token akses |
| `.login` (termasuk `cartToken` untuk digabung) | Publik |
| `.logout`, `.me`, `.updateProfile`, `.changePassword` | Sesi |
| `.address.list` / `.save` / `.delete` | Sesi |
| `.order.list` / `.view` / `.cancel`, `.order.claimable`, `.order.claim` | Sesi |
| `storefront.cart.*`, `storefront.checkout.options`, `storefront.order.checkout` | Publik; memakai akun bila ada sesi |

Unggah bukti memakai rute `POST /uploads/payment-proof` yang ada, dengan sesi dan nomor order sebagai pengganti token.

- **SCR-009** (tanpa retur dan data pribadi): `/akun`, `/akun/masuk`, `/akun/daftar`, `/akun/lupa-password`, `/akun/password`, `/akun/profil`, `/akun/alamat`, `/akun/pesanan`, `/akun/pesanan/<nomor>`. Semua form berfungsi tanpa JavaScript.
- **Audit** dengan pelaku `CUSTOMER`: akun diaktifkan, password diatur ulang, password diganti, pesanan diklaim. Tanpa email, nama, atau telepon di snapshot. Masuk yang gagal tidak diaudit; hanya dihitung di log.
- **`sign_up`** dikirim browser sekali, sesudah aktivasi (bukan atur ulang), dengan `method: "email"` dan hanya bila disetujui, lewat penanda sekali pakai yang sama dengan `order_placed` (`17` §4.2). Tag tidak dimuat di `/akun/akses/…` dan `/akun/password` [K]; event-nya dikirim di halaman berikutnya. Alamat halaman akun lain dilaporkan tanpa nomor pesanan [K].

## 9. Keamanan lain

- Password dan token tidak pernah masuk log, audit, outbox, atau pesan galat [K].
- Masuk selalu mengganti token sesi, jadi sesi yang ditanam penyerang tidak ikut naik hak.
- Parameter `?lanjut=` sesudah masuk hanya menerima path dari daftar tetap (`/akun`, `/akun/pesanan`, `/checkout`, `/keranjang`), sehingga tidak dapat dipakai mengarahkan ke situs lain.
- Tenant ditangguhkan: 503 seperti halaman lain; sesi tidak dicabut.
- Rotasi `ORDER_ACCESS_TOKEN_KEY` juga mematikan tautan aktivasi dan atur ulang yang belum dipakai.

## 10. Keputusan yang diminta dari pemilik

| # | Aturan | Usulan | Alasan |
|---|---|---|---|
| 1 | Kapan password dibuat | Sesudah menekan tautan email | Mencegah pengambilalihan akun oleh orang yang mendaftarkan email korban; form daftar juga menjadi satu isian |
| 2 | Password | Minimal 10 karakter, tanpa aturan simbol, menolak password umum | Panjang lebih berguna daripada simbol. NIST menyarankan 15 bila password satu-satunya pengaman; 10 dipilih supaya pembeli di ponsel tidak menyerah |
| 3 | Lama tetap masuk | 30 hari | ADR-028 |
| 4 | Klaim pesanan tamu | Customer memilih sendiri; tidak otomatis | Email dapat salah ketik oleh orang lain |
| 5 | Tautan pesanan lama sesudah diklaim | Tetap berfungsi. Pilihan lain: dimatikan, sesuai `09` §3.3 yang lama | Email berikutnya tetap punya tautan, dan pembeli yang salah mengetik email tidak kehilangan akses |
| 6 | Penggabungan cart | Jumlah terbesar per barang | Penjumlahan menggandakan isi bila customer masuk berulang |
| 7 | Batas untuk customer | 3 order belum lunas; batas waktu bayar 24 jam; tanpa batas jumlah per barang dan tanpa captcha | Parameter yang sudah ada; batas tamu dibuat untuk identitas yang belum terbukti |
| 8 | Email di checkout | Terkunci ke email akun | Pesanan dan emailnya selalu milik akun itu |
| 9 | Pemberitahuan bila email sudah terdaftar | Tidak ditampilkan di layar; dijelaskan lewat email | Mencegah orang lain memeriksa siapa pelanggan toko |
| 10 | Akun di beberapa toko satu company | Satu akun, masuk per toko; daftar pesanan per toko | 3.1.3.3 |
| 11 | Ganti email dan hapus akun | R1b, bersama hak data pribadi | Perlu verifikasi dua alamat dan aturan retensi. Sampai itu customer menghubungi toko |
| 12 | Pesanan manual yang dibuat staf | Tidak tampil di akun | Tercatat di storefront internal; email dan tautannya tetap berjalan |
| 13 | Data pendaftaran yang tidak diselesaikan | Dihapus sesudah 7 hari | Email orang yang belum tentu menjadi pelanggan |

## 11. Acceptance test

| ID | Isi |
|---|---|
| AT-ACC-01 | Daftar → email → aktivasi → langsung masuk; record tamu dinaikkan tanpa duplikat; sebelum aktivasi tidak dapat masuk; token sekali pakai, kedaluwarsa 24 jam dan 60 menit; membuka tautan berulang tidak menghabiskannya; dua penyimpanan bersamaan hanya satu yang berhasil [K] |
| AT-ACC-02 | Jawaban daftar, lupa password, dan masuk identik untuk email yang ada, tidak ada, dan pernah menjadi tamu; checkout tamu dengan email terdaftar tidak mengungkapkannya; batas email tahan restart [K] |
| AT-ACC-03 | Sesi: storefront, company, dan tenant lain ditolak; sesi staf dan customer tidak tertukar; atur ulang password mencabut semua, ganti password mencabut yang lain; token dan password tidak ada di database, log, outbox, audit, atau ekspor [K] |
| AT-ACC-04 | HTML ter-cache tidak pernah memuat data customer; `/akun` `no-store` dan `noindex`; `?lanjut=` ke luar ditolak; POST dari Origin lain ditolak; token disaring di log Caddy [K] |
| AT-ACC-05 | Penggabungan cart: jumlah terbesar, batas 50 baris, dua masuk bersamaan, SKU yang tidak dijual; cart akun tidak dapat dibuka dengan token |
| AT-ACC-06 | Checkout customer: batas 3 per akun tahan checkout paralel, tidak dihabiskan order tamu orang lain, batas waktu 24 jam, email terkunci, sesi berakhir tidak menjadi order tamu, tamu dimatikan; alur tamu tidak berubah [K] |
| AT-ACC-07 | Pesanan akun: daftar, rincian, unggah bukti, dan batal; order akun lain, toko lain, dan nomor acak mendapat 404 yang sama; klaim hanya untuk email yang sama dan belum diklaim, dan token lama tetap berfungsi [K] |
| AT-ACC-08 | Alamat: paling banyak 10, satu default; mengubahnya tidak mengubah order lama |
| AT-ACC-09 | `sign_up` sekali sesudah aktivasi, tidak sesudah atur ulang, dan hanya bila disetujui; tanpa tag di halaman bertoken; nomor pesanan tidak dilaporkan ke platform [K] |
| AT-ACC-10 | Seluruh alur di ponsel dan tanpa JavaScript |

## 12. Urutan PR kode

1. Migration `0035`, akun, kredensial, sesi customer, permintaan akses, email, batas laju, audit, dan `storefront.account.*` untuk masuk dan password.
2. Layar akun, profil, alamat, cart akun dan penggabungannya, serta penyaringan log.
3. Checkout customer, daftar dan rincian pesanan, klaim, dan `sign_up`.

**Pekerjaan pemilik:** menambah penyaringan `/akun/akses/…` di Caddy production, sama seperti `/pesanan/akses/…`, sebelum PR 2 dirilis. Tidak ada secret atau akun layanan baru.
