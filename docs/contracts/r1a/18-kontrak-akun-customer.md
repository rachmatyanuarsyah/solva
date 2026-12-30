# Kontrak R1a — 18 Akun customer (S2b)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.3](../../requirements/03-storefront-customer.md), [3.1.17](../../requirements/17-notifikasi.md), [security 12](../../security.md), [data-model 9.3](../../data-model.md), ADR-028, ADR-045–047, kontrak [`08`](08-erd-storefront.md), [`09`](09-kontrak-checkout.md), [`10`](10-kontrak-pembayaran.md), dan [`17`](17-kontrak-analytics.md). FR: FR-025, FR-026 (klaim), FR-028, FR-030, dan `sign_up` dari FR-136.
>
> Status: **disetujui pemilik produk 2026-12-29** (§10 = DEC-R1A-142–155, menurut urutannya).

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

Modul **Customer** memiliki `customer_accounts`, `customer_credentials`, `customer_addresses`, `customer_access_requests`, dan `carts`. Sesinya disimpan di `sessions` milik Identity dengan `audience = CUSTOMER` (ADR-028). Identity menambah tiga fungsi yang bekerja di dalam transaksi pemanggil: membuat, membaca, dan mencabut sesi customer; fungsi sesi staf tidak berubah. Order dan Payment tetap pemilik datanya; akun hanya menjadi cara kedua membuktikan akses, di samping token order (§6).

## 2. Data (migration `0035`)

| Tabel | Perubahan |
|---|---|
| `customer_accounts` | `kind` boleh `REGISTERED`; `activated_at`, terisi tepat saat `REGISTERED`. `app_rw` mendapat UPDATE hanya untuk `full_name`, `phone`, `kind`, `activated_at`, `updated_at`; trigger menolak `REGISTERED` kembali menjadi `GUEST` |
| `customer_credentials` (baru) | `customer_account_id` unik, `password_hash` (Argon2id, parameter sama dengan staf), `password_changed_at`. Constraint trigger `DEFERRABLE` menjaga akun `REGISTERED` selalu punya kredensial |
| `customer_addresses` (baru) | Kolom sama dengan alamat checkout (`09` §4.1) ditambah `label` dan `is_default`; paling banyak 10 per akun dan satu default (dijaga database) |
| `customer_access_requests` (baru) | Permintaan tautan: `storefront_id`, `email_normalized`, `client_hash` (HMAC alamat klien), `token_hash`, `expires_at`, `used_at`. Dihapus job harian 7 hari sesudah dibuat |
| `sessions` | `user_id` boleh NULL; kolom baru `customer_account_id` dengan FK komposit. CHECK: `CUSTOMER` mengisi `customer_account_id` saja, `STAFF` dan `PLATFORM` mengisi `user_id` saja [K] (DEF-R1A-149). `csrf_secret_hash` diisi hash acak seperti sesi staf |
| `carts` | Tepat satu dari `token_hash` atau `customer_account_id` yang terisi. Satu cart `ACTIVE` per `(storefront_id, customer_account_id)`. Trigger identitas ditulis ulang dengan `IS DISTINCT FROM`, karena versi `0016` tidak menolak perubahan dari atau ke NULL |
| `orders` | `account_linked_at`: kapan order masuk ke akun. Hanya boleh berubah dari NULL menjadi terisi, dan hanya untuk order buatan customer [K]. `orders_immutable` ditulis ulang dari versi `0028` |
| `notification_deliveries` | `recipient_type` boleh `ACCESS_REQUEST` dengan `recipient_id` = id permintaan, dan CHECK `recipient_ref` menyesuaikan; `storefront_id` dengan FK komposit, wajib untuk template akun. Tanpa FK ke `customer_access_requests`, karena barisnya dihapus lebih dulu |
| `order_attributions` | CHECK path juga menolak `/akun/akses` |

- Semua tabel baru: RLS `FORCE`, FK komposit, grant per kolom. **Tanpa** `SECURITY DEFINER`, `BYPASSRLS`, atau permission baru: tenant, company, dan storefront selalu diketahui dari `Host` sebelum sesi dibaca, jadi sesi customer dibaca di bawah RLS biasa dan `auth_find_session` tidak dipakai maupun diubah.
- Kredensial customer ditulis `app_rw`, berbeda dari kredensial staf yang hanya ditulis `app_auth`. Password customer tidak memberi hak di admin, dan penulisannya harus satu transaksi dengan akun, sesi, dan cart di bawah RLS tenant.
- Ekspor data: alamat tersimpan masuk jenis "Customer"; kredensial, permintaan akses, dan sesi tidak pernah diekspor [K].
- Job harian melewati tenant yang ditangguhkan, jadi permintaan aksesnya baru terhapus sesudah tenant aktif lagi.

## 3. Daftar, aktivasi, dan lupa password

### 3.1 Satu permintaan untuk keduanya

1. Pengunjung mengisi **email saja** di `/akun/daftar` atau `/akun/lupa-password`. Keduanya memanggil procedure yang sama.
2. Server menyimpan satu `customer_access_requests` (`expires_at` = 24 jam) dan event outbox berisi id-nya, lalu selalu menjawab: "Kami mengirim tautan ke email itu. Periksa kotak masuk dan spam."
3. Worker memeriksa keberadaan akun dan memilih emailnya:
   - **sudah punya akun:** tautan atur password baru. Masa berlakunya diperpendek menjadi 60 menit sejak permintaan, di transaksi yang sama dengan pembuatan delivery;
   - **belum punya akun**, termasuk yang pernah belanja sebagai tamu: tautan aktivasi, 24 jam.
4. Tautan membuka form password, ditambah nama dan telepon (keduanya wajib, DEC-R1A-156) untuk aktivasi. Sesudah disimpan, customer langsung masuk.

- **Password dibuat sesudah email terbukti, bukan saat mendaftar** [K] (DEF-R1A-150). Bila password diisi di awal, orang lain dapat mendaftarkan email korban dengan password pilihannya, menunggu korban menekan tautan verifikasi, lalu masuk ke akun korban.
- Jawaban, status HTTP, dan pekerjaan di server sama untuk setiap email, sehingga keberadaan akun tidak dapat ditebak [K].
- **Tujuan ditentukan ulang saat form disimpan**, di bawah kunci email per company: akun `REGISTERED` → selalu atur ulang (nama dan telepon tidak berubah, semua sesi dicabut, tanpa `sign_up`); selain itu → aktivasi [K]. Dua tautan aktivasi untuk email yang sama karena itu tidak dapat menimpa akun yang sudah aktif.
- `customer_accounts` baru dibuat, atau record `GUEST` dinaikkan, saat password disimpan. Nama dan telepon lama dari belanja tamu ditimpa isian pemilik email.

### 3.2 Token

- Token = `base64url(HMAC-SHA256(ORDER_ACCESS_TOKEN_KEY, "customer-access:{tenant_id}:{id permintaan}"))`; database hanya menyimpan SHA-256-nya. Awalan itu memisahkannya dari token order. Tidak ada secret baru. Token tidak pernah masuk outbox, `notification_deliveries`, atau log [K].
- Sekali pakai. Menyimpan atau mengganti password mematikan semua permintaan lain untuk email itu di seluruh toko company.
- Membuka tautan **tidak** menghabiskannya, karena pemindai email membuka tautan lebih dulu; yang menghabiskannya hanya menyimpan form.
- `GET /akun/akses/<token>` memeriksa token, menulis cookie `solva_akses` (`httpOnly`, 60 menit, `Path=/akun`), lalu 303 ke `/akun/password`. Token yang salah, kedaluwarsa, atau sudah dipakai → halaman 404 yang sama dengan tautan minta ulang. Aturannya sama dengan `/pesanan/akses/…` (`10` §7.2): hanya bentuk kanonik, `no-store`, `no-referrer`, dan disaring dari log Caddy, termasuk di header `Location` redirect dari domain non-primer [K].
- `/akun/password` memakai `Referrer-Policy: same-origin`, bukan `no-referrer`: dengan `no-referrer` browser mengirim `Origin: null` dan form-nya ditolak pemeriksaan CSRF (`09` §5.2).
- Form menampilkan email yang akan diaktifkan dan membawa id permintaan (bukan token). Bila tidak cocok dengan cookie, misalnya karena dua tautan dibuka di dua tab, form dimuat ulang tanpa menyimpan apa pun [K]. Cookie dihapus sesudah berhasil.
- Tautan akun tidak dapat menimpa sesi yang sedang berjalan sebelum form disimpan. Penimpaan cookie `solva_order` lewat tautan pesanan (DEF-R1A-82) tetap diterima; customer yang masuk memakai `/akun/pesanan`, yang tidak bergantung pada cookie itu.

### 3.3 Password

- 10–128 karakter, tanpa aturan huruf besar, angka, atau simbol. Ditolak bila termasuk daftar password umum, atau sama dengan email atau nama toko. Karakter apa pun boleh, termasuk spasi; Unicode dinormalisasi NFC.
- Argon2id dihitung di luar transaksi database, paling banyak 4 bersamaan per proses api, di slot yang terpisah dari login staf. Antreannya paling banyak 20 permintaan dan 2 detik; lebih dari itu langsung `RATE_LIMITED`, supaya pembeli melihat pesan yang benar sebelum batas 5 detik klien storefront.
- Token akses diperiksa sebelum Argon2, sehingga token acak tidak memakai CPU.
- **Transaksi yang membuat sesi mengunci baris kredensial dan memastikan `password_hash`-nya masih sama dengan yang diverifikasi**; bila berbeda → `UNAUTHORIZED` [K]. Tanpa ini, login dengan password lama yang sedang mengantre dapat lolos sesudah password diatur ulang. Aturan yang sama berlaku untuk ganti password.

## 4. Masuk dan sesi

- `/akun/masuk`: email dan password. Email tidak dikenal, belum aktif, dan password salah menghasilkan jawaban dan waktu kerja yang sama [K].
- Sesi: token acak 32 byte, hanya SHA-256-nya yang disimpan; cookie `__Host-solva_cust` (`solva_cust` tanpa HTTPS di development), `httpOnly`, `Secure`, `SameSite=Lax`, tanpa `Domain`, sehingga toko lain di domain induk yang sama tidak dapat membaca maupun menimpanya; **30 hari** sejak masuk. Setiap masuk membuat token baru. `last_seen_at` diisi saat sesi dibuat saja.
- Setiap permintaan memeriksa sesi belum dicabut, belum kedaluwarsa, `audience = CUSTOMER`, dan `storefront_id` sama dengan storefront dari `Host` [K]. Sesi customer tidak pernah diterima procedure staf, dan sebaliknya [K].
- **Sesi yang dikirim tetapi tidak sah selalu dijawab `UNAUTHORIZED`, juga di procedure publik; tidak pernah turun menjadi tamu** [K]. Pesannya "Silakan masuk kembali", bukan pesan gagal masuk (DEC-R1A-157). Storefront menghapus cookienya dan mengarahkan ke halaman masuk.
- Akun berlaku untuk satu company: di dua toko milik company yang sama, email dan password-nya sama, tetapi masuk dilakukan per toko.
- Keluar mencabut sesi itu dan juga menghapus cookie `solva_order`, supaya pesanan tidak tetap terbuka di perangkat bersama. Atur ulang password mencabut **semua** sesi akun; ganti password mencabut semua sesi selain yang sedang dipakai [K]. Keduanya mengirim email "Password Anda diubah" tanpa tautan masuk.
- Ganti password meminta password lama.
- CSRF: form hanya diterima dari Origin toko itu (`09` §5.2) dan `SameSite=Lax`.

### 4.1 Batas laju

Identitas email selalu `{tenant}:{company}:{email}`, sehingga serangan di satu toko tidak memengaruhi toko tenant lain [K].

| Batas | Nilai | Bila tercapai |
|---|---|---|
| Masuk, per email dan alamat klien | 10 gagal / 5 menit | `RATE_LIMITED` |
| Masuk, per email | 50 gagal / jam | Captcha wajib; bila captcha tidak dipasang, `RATE_LIMITED` |
| Masuk dan simpan password, per alamat klien | 60 / 10 menit | `RATE_LIMITED` |
| Minta tautan, per alamat klien | 10 / 10 menit; captcha wajib mulai yang ke-5 | `RATE_LIMITED` |
| Minta tautan, per email dan alamat klien | 3 / jam dan 5 / hari | Jawaban sukses yang sama, tanpa email |
| Minta tautan, per email | 20 / hari | Jawaban sukses yang sama, tanpa email |
| Email akses per toko | 200 / jam | Jawaban sukses yang sama, tanpa email, dan galat di log |
| Ganti password, password lama salah | 10 / 15 menit per akun | `RATE_LIMITED` |
| Ubah cart akun | 120 / 5 menit per akun | `RATE_LIMITED` |

- Batas per alamat diperiksa lebih dulu, dan permintaan yang ditolak di sana tidak menambah hitungan email. Satu alamat karena itu tidak dapat mengunci korban dari masuk atau dari meminta tautan. Penyerang dengan banyak alamat masih dapat menghabiskan 20 tautan per hari untuk satu email; ini diterima. Akun tidak pernah dikunci permanen.
- Ketiga batas email dihitung dari `customer_access_requests` dengan advisory lock per email, jadi tahan restart. Batas per toko melindungi reputasi domain pengirim, yang dipakai bersama semua toko.
- Captcha memakai Turnstile yang ada (`10` §10) dengan `action` sendiri.
- Klaim dan batal memakai `storefront.order_action.ip`; unggah bukti memakai kedua bucket ADR-0047. Selain batas email, bucket ada di memori proses, sama dengan ADR-045–047.

### 4.2 HTML bersama

Halaman publik di-cache bersama (`08` §5), jadi **tidak pernah** memuat nama customer atau keadaan masuk [K]. Header selalu menampilkan satu tautan "Akun" ke `/akun`; server mengarahkannya ke halaman masuk atau ringkasan akun. `/akun` dan semua halaman di bawahnya masuk daftar halaman pribadi: `no-store`, tidak di-cache, `noindex`.

## 5. Cart

- Saat masuk, cart akun dibaca dari sesi, bukan dari cookie. Beberapa perangkat karena itu melihat cart yang sama.
- **Penggabungan** terjadi sekali, di transaksi yang membuat sesi, juga saat aktivasi dan atur ulang: isi cart tamu dipindahkan ke cart akun, cart tamu dihapus, dan cookie `solva_cart` dihapus. SKU yang ada di keduanya memakai **jumlah terbesar**, bukan penjumlahan, supaya masuk berulang tidak menggandakan isi. Lewat 50 baris, baris tamu yang berlebih dibuang dan customer diberi tahu.
- Urutan kunci: akun, cart akun, lalu cart tamu.
- Cart akun kedaluwarsa 30 hari sesudah perubahan terakhir, sama dengan cart tamu. Yang kedaluwarsa dikosongkan dan dipakai lagi, tidak menunggu pembersihan.
- Sesudah keluar, browser memulai cart kosong; cart akun tetap tersimpan. Cart akun tidak pernah dapat dibuka dengan token [K].

## 6. Pesanan

### 6.1 Checkout sebagai customer

Alur `09` §4.2 tetap, dengan perbedaan berikut:

| Aturan | Tamu | Customer yang masuk |
|---|---|---|
| Email | Diisi | Email akun; tidak dapat diganti di checkout [K] |
| Nama, telepon, alamat | Diisi | Terisi dari akun, dapat diubah untuk pesanan itu; "Simpan alamat ini" opsional |
| Order belum lunas | Per email, perangkat, dan IP | `checkout.customer.max_unpaid_orders` (3) per akun per storefront, dihitung dari order `PLACED` yang sudah masuk ke akun itu, dengan advisory lock per akun |
| Batas waktu bayar | `checkout.guest.payment_deadline_hours` (6 jam) | `payments.manual_transfer.deadline_hours` (24 jam) |
| Jumlah per SKU | `checkout.guest.max_qty_per_sku` (10) | Sama, sampai akun itu punya satu pesanan yang sudah dibayar; sesudah itu tidak dibatasi |
| Captcha | Menurut `checkout.guest.captcha` | Tidak ada; email sudah terbukti |
| `checkout.guest.enabled` = `false` | Ditolak, diarahkan masuk atau mendaftar | Tetap berjalan |

- Order tamu dengan email yang sama tetapi belum diklaim **tidak** dihitung ke batas akun, supaya orang lain tidak dapat menghabiskan batas milik customer [K]. Sebaliknya, ketiga hash identitas tetap disimpan di order akun, sehingga order itu ikut dihitung ke batas tamu.
- **Form checkout membawa penanda untuk siapa form itu dibuat** (tamu, atau hash id akun). Bila berbeda dari keadaan saat dikirim, misalnya karena masuk, keluar, ganti akun di tab lain, atau sesi berakhir, tidak ada order yang dibuat dan form dimuat ulang dengan penjelasan [K].
- Hash idempotency memakai id akun sebagai pengganti `cartToken`. Kunci milik checkout tamu yang dikirim ulang sesudah masuk → `IDEMPOTENCY_CONFLICT`, dengan pesan untuk memeriksa email karena pesanannya mungkin sudah dibuat.
- Tamu yang memakai email milik akun terdaftar tetap dapat checkout, tanpa pemberitahuan apa pun tentang akun itu [K].
- Checkout customer tidak menulis cookie `solva_order` dan mengarah ke `/akun/pesanan/<nomor>`.
- "Simpan alamat ini" saat alamat sudah 10: pesanan tetap dibuat, alamat tidak disimpan, dan customer diberi tahu. Menghapus alamat default menjadikan alamat yang terakhir dipakai atau diubah sebagai default baru.

### 6.2 Daftar dan rincian

- `/akun/pesanan` memuat order storefront ini yang `account_linked_at`-nya terisi milik akun itu, terbaru dulu, 20 per halaman. Order manual oleh staf tidak tampil, karena tercatat di storefront internal (§10 #12).
- `/akun/pesanan/<nomor>` menampilkan isi yang sama dengan `/pesanan`: status, instruksi bayar, unggah bukti, batal, pengiriman, refund, dan privasi. Email, telepon, dan nama tetap disamarkan seperti di `/pesanan`.
- Aksinya memakai fungsi domain yang sama dengan jalur tamu; yang berbeda hanya bukti aksesnya: token order, **atau** sesi customer dan nomor order. Order milik akun lain, storefront lain, dan nomor yang tidak ada mendapat 404 yang sama [K].
- Order yang sudah masuk ke akun tetap terbuka dari akun itu walau tokennya dicabut staf atau masa berlaku 30 harinya habis.
- Penarikan persetujuan pelacakan tersedia dari akun dengan aturan yang sama (`17` §3.4), tanpa batas laju.

### 6.3 Klaim pesanan tamu

- `/akun/pesanan` menampilkan "Ada pesanan tamu dengan email ini" bila ada order storefront ini dengan email yang sama dan belum masuk ke akun mana pun: nomor, tanggal, dan total. Customer memilih mana yang ditambahkan. **Tidak otomatis**, karena pesanan itu dapat dibuat orang yang salah mengetik email.
- Order yang tokennya sudah dicabut staf tidak ditawarkan dan tidak dapat diklaim, karena pencabutan biasanya berarti emailnya salah [K]. Order `PLACED` boleh diklaim dan ikut dihitung ke batas akun, walau melewatinya. Dua klaim bersamaan hanya satu yang tercatat.
- Klaim mengisi `account_linked_at`, diaudit dengan pelaku `CUSTOMER`, dan tidak dapat dibatalkan customer.
- **Token order tidak dicabut saat klaim** (§10 #5; mengganti `09` §3.3). Tautan di email lama dan baru tetap berfungsi, dan pembeli yang salah mengetik email tidak kehilangan akses ke pesanan yang belum dibayarnya.

## 7. Email

Memakai modul notifikasi (`10` §7.1) dengan tiga template baru, tanpa promosi:

| `template_key` | Pemicu |
|---|---|
| `customer_activate` | Permintaan tautan, belum ada akun |
| `customer_reset_password` | Permintaan tautan, sudah punya akun |
| `customer_password_changed` | Password diatur ulang atau diganti |

- Kedua template pertama menyebut: "Abaikan bila Anda tidak memintanya."
- Penerima permintaan akses dibaca dari `customer_access_requests`, karena customer-nya mungkin belum ada. Nama pengirim dan tautan memakai storefront tempat permintaan dibuat dan domain primernya saat email dikirim. Toko tanpa domain aktif → `FAILED` (`NO_HOST`).
- Percobaan ulang sesudah token kedaluwarsa atau dimatikan berakhir `FAILED` (`EXPIRED`) tanpa dikirim.

## 8. Procedure, rute, audit, dan analytics

Procedure bernama `storefront.account.*`, karena domain toko hanya meneruskan awalan `storefront.` (DEF-R1A-151). Yang memerlukan sesi memakai `customerProcedure`; token sesi dikirim storefront di header `Authorization`, tidak di input, sehingga tidak ikut tercatat bersama input.

| Procedure | Akses |
|---|---|
| `.requestAccess` (`email`, `captchaToken`) | Publik |
| `.accessInfo` (tujuan, email, dan id permintaan dari token), `.setPassword` (termasuk `cartToken`) | Token akses |
| `.login` (termasuk `cartToken` dan `captchaToken`) | Publik |
| `.logout`, `.me`, `.updateProfile`, `.changePassword` | Sesi |
| `.address.list` / `.save` / `.delete` | Sesi |
| `.order.list` / `.view` / `.cancel` / `.withdrawConsent`, `.order.claimable`, `.order.claim` | Sesi |
| `storefront.cart.*`, `storefront.checkout.options`, `storefront.order.checkout` | Publik; memakai akun bila ada sesi |

Unggah bukti memakai rute `POST /uploads/payment-proof` yang ada, dengan `Authorization` dan `X-Order-Number` sebagai pengganti token; permintaan yang membawa lebih dari satu bukti akses ditolak.

- **SCR-009** (tanpa retur dan data pribadi): `/akun`, `/akun/masuk`, `/akun/daftar`, `/akun/lupa-password`, `/akun/password`, `/akun/profil`, `/akun/alamat`, `/akun/pesanan`, `/akun/pesanan/<nomor>`. Semua form berfungsi tanpa JavaScript, kecuali saat captcha wajib; halaman itu menjelaskannya dengan `<noscript>`, sama dengan checkout (`10` §10).
- **Audit** dengan pelaku `CUSTOMER`: `customer.account.activated`, `customer.password.reset`, `customer.password.changed`, dan `customer.order.claimed`, dengan `actor_id` = id akun serta hash alamat klien dan user agent (`16` §2.1). Tanpa email, nama, atau telepon di snapshot. Masuk yang gagal tidak diaudit; hanya dihitung di log.
- **`sign_up`** dikirim browser sekali, sesudah aktivasi (bukan atur ulang), dengan `method: "email"` dan hanya bila disetujui, lewat penanda sekali pakai yang sama dengan `order_placed` (`17` §4.2). Event-nya dikirim di halaman akun yang dibuka sesudah password disimpan.
- **Tag tidak berjalan di `/akun/akses/…` dan `/akun/password`** [K]: masuk ke dan keluar dari halaman password selalu memuat ulang dokumen, dan halaman itu tidak merender pelacak. Path `/akun/akses` tidak pernah direkam atribusi, ditolak di browser, server, dan database. Alamat dan perujuk yang dilaporkan ke platform memakai `/akun/pesanan/[nomor]`, tanpa nomor aslinya [K].

## 9. Keamanan lain

- Password dan token tidak pernah masuk log, audit, outbox, atau pesan galat [K].
- Masuk selalu mengganti token sesi, jadi sesi yang ditanam penyerang tidak ikut naik hak.
- Parameter `?lanjut=` sesudah masuk hanya menerima path dari daftar tetap (`/akun`, `/akun/pesanan`, `/checkout`, `/keranjang`), sehingga tidak dapat dipakai mengarahkan ke situs lain.
- Tenant ditangguhkan: 503 seperti halaman lain; sesi tidak dicabut.
- Rotasi `ORDER_ACCESS_TOKEN_KEY` juga mematikan tautan aktivasi dan atur ulang yang belum dipakai.

## 10. Keputusan pemilik

Disetujui 2026-12-29: usulan #1–#14 = DEC-R1A-142–155.

| # | Aturan | Usulan | Alasan |
|---|---|---|---|
| 1 | Kapan password dibuat | Sesudah menekan tautan email | Mencegah pengambilalihan akun oleh orang yang mendaftarkan email korban; form daftar juga menjadi satu isian |
| 2 | Password | Minimal 10 karakter, tanpa aturan simbol, menolak password umum | Panjang lebih berguna daripada simbol. **Ini di bawah syarat NIST**, yang mewajibkan 15 karakter bila password satu-satunya pengaman; risikonya diterima supaya pembeli di ponsel tidak menyerah. Pilihan lain: 15 |
| 3 | Lama tetap masuk | 30 hari (ADR-028) | Pembeli jarang kembali setiap hari. Risikonya: di ponsel yang dipakai bersama, orang lain dapat membuka akun yang tidak dikeluarkan |
| 4 | Klaim pesanan tamu | Customer memilih sendiri; tidak otomatis | Email dapat salah ketik oleh orang lain |
| 5 | Tautan pesanan lama sesudah diklaim | Tetap berfungsi. Pilihan lain: dimatikan, sesuai `09` §3.3 yang lama | Email berikutnya tetap punya tautan, dan pembeli yang salah mengetik email tidak kehilangan akses. Risikonya: siapa pun yang memegang tautan lama tetap dapat melihat dan membatalkan pesanan itu |
| 6 | Penggabungan cart | Jumlah terbesar per barang | Penjumlahan menggandakan isi bila customer masuk berulang |
| 7 | Batas untuk customer | 3 order belum lunas dan batas waktu bayar 24 jam, tanpa captcha. Jumlah per barang tetap 10 sampai ada satu pesanan yang dibayar | Akun baru mudah dibuat, jadi tanpa batas jumlah seseorang dapat menahan ribuan stok selama 24 jam tanpa membayar. Sisa risikonya: 3 pesanan × 50 barang × 10 buah per akun |
| 8 | Email di checkout | Terkunci ke email akun | Pesanan dan emailnya selalu milik akun itu |
| 9 | Pemberitahuan bila email sudah terdaftar | Tidak ditampilkan di layar; dijelaskan lewat email | Mencegah orang lain memeriksa siapa pelanggan toko |
| 10 | Akun di beberapa toko satu company | Satu akun, masuk per toko; daftar pesanan per toko | 3.1.3.3 |
| 11 | Ganti email dan hapus akun | R1b, bersama hak data pribadi | Perlu verifikasi dua alamat dan aturan retensi. **Sampai itu toko tidak punya cara melakukannya di admin**; permintaan ditangani manual oleh pengelola sistem. Perlu dibaca bersama tinjauan legal OD-16 |
| 12 | Pesanan manual yang dibuat staf | Tidak tampil di akun | Tercatat di storefront internal; email dan tautannya tetap berjalan |
| 13 | Data permintaan tautan | Dihapus sesudah 7 hari; untuk tenant yang ditangguhkan, sesudah aktif lagi | Email orang yang belum tentu menjadi pelanggan |
| 14 | Captcha saat meminta tautan | Mulai permintaan ke-5 dari satu alamat dalam 10 menit, dan paling banyak 200 email akun per toko per jam | Tanpa batas, form daftar dapat dipakai mengirim email massal dan merusak reputasi domain pengirim semua toko, termasuk email instruksi bayar |

## 11. Acceptance test

| ID | Isi |
|---|---|
| AT-ACC-01 | Daftar → email → aktivasi → langsung masuk; record tamu dinaikkan tanpa duplikat; sebelum aktivasi tidak dapat masuk; token sekali pakai, kedaluwarsa 24 jam dan 60 menit; membuka tautan berulang tidak menghabiskannya; dua penyimpanan bersamaan hanya satu yang berhasil; tautan aktivasi untuk akun yang sudah aktif menjadi atur ulang; dua tautan di dua tab tidak menukar akun; worker lambat tidak mengirim tautan mati; domain primer yang berubah [K] |
| AT-ACC-02 | Jawaban daftar, lupa password, dan masuk identik untuk email yang ada, tidak ada, dan pernah menjadi tamu; checkout tamu dengan email terdaftar tidak mengungkapkannya. Satu alamat tidak dapat mengunci korban dari masuk atau meminta tautan; batas email tahan restart, terpisah antar-company, dan dibatasi per toko; antrean password penuh menghasilkan `RATE_LIMITED` di layar [K] |
| AT-ACC-03 | Sesi: storefront, company, dan tenant lain ditolak; sesi staf dan customer tidak tertukar; atur ulang password mencabut semua, ganti password mencabut yang lain; login dengan password lama yang balapan dengan atur ulang ditolak; sesi tidak sah tidak turun menjadi tamu; keluar menutup pesanan di perangkat bersama; token dan password tidak ada di database, log, outbox, audit, atau ekspor [K] |
| AT-ACC-04 | HTML ter-cache tidak pernah memuat data customer; `/akun` `no-store` dan `noindex`; `?lanjut=` ke luar ditolak; POST dari Origin lain ditolak; token disaring di log Caddy [K] |
| AT-ACC-05 | Penggabungan cart: jumlah terbesar, batas 50 baris, dua masuk bersamaan, SKU yang tidak dijual, saat aktivasi, dan cart akun yang sudah kedaluwarsa; cart akun tidak dapat dibuka dengan token |
| AT-ACC-06 | Checkout customer: batas 3 per akun tahan checkout paralel, tidak dihabiskan order tamu orang lain, batas waktu 24 jam, batas jumlah sampai ada pesanan dibayar, email terkunci; masuk, keluar, atau ganti akun di tab lain tidak membuat order untuk akun yang salah; kunci idempotency sebelum dan sesudah masuk; tamu dimatikan; alur tamu tidak berubah [K] |
| AT-ACC-07 | Pesanan akun: daftar, rincian, unggah bukti, dan batal; order akun lain, toko lain, dan nomor acak mendapat 404 yang sama; klaim hanya untuk email yang sama, belum diklaim, dan token yang belum dicabut, tahan klaim bersamaan; `account_linked_at` tidak dapat dikosongkan atau diganti di database; token lama tetap berfungsi; penarikan persetujuan dari akun [K] |
| AT-ACC-08 | Alamat: paling banyak 10, satu default, dan default baru saat yang lama dihapus; mengubahnya tidak mengubah order lama |
| AT-ACC-09 | `sign_up` sekali sesudah aktivasi, tidak sesudah atur ulang, dan hanya bila disetujui; tanpa tag di halaman bertoken; nomor pesanan tidak dilaporkan ke platform, di alamat, perujuk, maupun parameter event (`17` §4.2, DEC-R1A-158) [K] |
| AT-ACC-10 | Seluruh alur di ponsel, dan tanpa JavaScript selama captcha tidak wajib |

## 12. Urutan PR kode

1. Migration `0035`, akun, kredensial, sesi customer, permintaan akses, email, batas laju, audit, dan `storefront.account.*` untuk masuk dan password.
2. Layar akun, profil, alamat, cart akun dan penggabungannya, serta penyaringan log.
3. Checkout customer, daftar dan rincian pesanan, klaim, dan `sign_up`.

**Pekerjaan pemilik:** menambah penyaringan `/akun/akses/…` di Caddy production untuk path **dan** header `Location`, sama seperti `/pesanan/akses/…`, sebelum PR 2 dirilis. Tidak ada secret atau akun layanan baru.
