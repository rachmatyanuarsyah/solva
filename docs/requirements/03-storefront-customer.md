# Kebutuhan 3.1.3 Storefront & Customer
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: FR dan aturan normatif Storefront & Customer

#### 3.1.3 Storefront & Customer

| ID | Kebutuhan | Prioritas | Rilis |
|---|---|---|---|
| FR-021 | Storefront per company/channel dengan resolver domain yang hanya melayani domain `ACTIVE` | Must | R1a |
| FR-022 | Custom domain dengan verifikasi DNS dan TLS on-demand | Must | R1a |
| FR-023 | Halaman publik SSR: beranda, kategori, produk, konten, pencarian | Must | R1a |
| FR-024 | Pencarian produk dengan toleransi salah ketik | Must | R1a |
| FR-025 | Akun customer company-scoped dengan verifikasi email | Must | R1a |
| FR-026 | Guest checkout dan klaim order guest | Must | R1a |
| FR-027 | Batas checkout guest (order belum lunas, IP, qty per SKU, batas waktu, captcha) | Must | R1a |
| FR-028 | Batas order belum lunas untuk customer terdaftar | Must | R1a |
| FR-029 | Cart persisten dan repricing di server saat checkout | Must | R1a |
| FR-030 | Akun customer: order, unggah bukti, tracking, alamat | Must | R1a |
| FR-031 | Pengajuan retur oleh customer | Must | R1b |
| FR-032 | Ekspor data pribadi customer dan anonimisasi atas permintaan | Must | R1b |
| FR-033 | Verified review, FAQ, tiket | Could | R2 |

##### 3.1.3.1 Storefront dan domain

- `storefronts` milik tepat satu company dan satu channel `WEBSITE`. Jumlahnya dibatasi `max_storefronts`. Pengecualian: storefront internal "Order manual" per company di channel `MANUAL`, tanpa domain dan tidak dihitung `max_storefronts`, khusus order manual (FR-063, DEC-R1A-34, kontrak R1a `10` §7.3).
- `storefront_domains` adalah registry domain yang unik global sejak `VERIFIED` (klaim yang belum terbukti tidak mengunci domain, kontrak R1a `19` §1), bertipe `PLATFORM_SUBDOMAIN` atau `CUSTOM`, dengan FK komposit `(tenant_id, company_id, storefront_id)` ke `storefronts(tenant_id, company_id, id)` (Bagian 9.4).
- Lifecycle domain: `PENDING_VERIFICATION → VERIFIED → ACTIVE`, atau `FAILED`/`DISABLED`.
  - `VERIFIED`: kepemilikan DNS terbukti; boleh dipakai **hanya** untuk penerbitan sertifikat (ACME challenge).
  - `ACTIVE`: sertifikat terbit; **resolver hanya melayani domain `ACTIVE`**.
- Resolver mengambil tenant, company, dan channel dari baris `storefronts`, **bukan** dari kolom tenant/company di baris domain.
- Satu domain `is_primary` per storefront; domain lain di-redirect 301 ke domain primer.
- Host tak dikenal → 404 generik. Tenant `SUSPENDED`/`OFFBOARDING` → 503. Storefront `DISABLED` → 404.
- Peta domain boleh di-cache (TTL ≤ 60 detik, invalidasi saat berubah) hanya untuk routing.
- Verifikasi ulang domain custom harian; gagal 7 hari berturut-turut → `DISABLED` dan pemegang `storefront.domain.manage` diberi notifikasi (kontrak R1a `19` §6–§7).
- R1a: maksimal satu custom domain per storefront.

##### 3.1.3.2 Halaman dan pencarian

- Halaman: beranda, listing kategori, detail produk, pencarian dengan filter/sort/paginasi, cart, checkout, halaman konten, registrasi/login/reset password. Aturan rendering dan cache: Bagian 7.8. Aturan SEO: Bagian 15.
- Ketersediaan yang ditampilkan dihitung dari warehouse `PHYSICAL` `is_sellable = true` sesuai prioritas fulfillment storefront (3.1.10.2). Cost tidak pernah dikirim ke storefront.
- Pencarian (ADR-023): PostgreSQL FTS dengan konfigurasi `simple` + `unaccent`, ditambah `pg_trgm` untuk salah ketik dan pencarian awalan. Bobot: nama produk (A) > kategori/brand (B) > deskripsi (C). Hasil diurutkan `ts_rank` lalu kemiripan trigram.

##### 3.1.3.3 Identitas customer

- `customer_accounts` unik per `(tenant_id, company_id, email_normalized)`.
- Guest checkout membuat record customer tanpa kredensial; email wajib. Order guest dapat diklaim setelah email diverifikasi.
- Password Argon2id; verifikasi email wajib sebelum login pertama; token reset sekali pakai berumur 60 menit.
- Session customer terikat ke storefront dan company-nya.

##### 3.1.3.4 Batas checkout

Parameter guest dan customer (Bagian 3.3) berlaku per storefront.

- **Order belum lunas** = order `PLACED` dengan payment `PENDING` atau `UNDER_REVIEW`.
- Guest dihitung terpisah per dimensi: email ternormalisasi, cookie perangkat, dan alamat IP. Jika salah satu dimensi melewati batasnya, checkout ditolak dengan `UNPAID_ORDER_LIMIT_REACHED`, dan customer diarahkan menyelesaikan atau membatalkan order sebelumnya.
- Batas IP sengaja lebih longgar daripada batas email karena pengguna seluler dan kantor di Indonesia sering berbagi IP.
- Qty satu SKU dalam satu order guest dibatasi `checkout.guest.max_qty_per_sku`; pelanggaran ditolak `QTY_LIMIT_EXCEEDED`.
- Customer terdaftar dibatasi `checkout.customer.max_unpaid_orders` per akun.
- Pengecekan batas dilakukan di dalam transaksi checkout dengan advisory lock per identitas, sehingga checkout paralel tidak dapat sama-sama lolos.
- Batas waktu unggah bukti untuk guest diambil dari `checkout.guest.payment_deadline_hours` dan disimpan di snapshot order. Nilainya wajib ≤ `payments.manual_transfer.deadline_hours`.
- Captcha: `checkout.guest.captcha` = `OFF`, `ADAPTIVE` (default; muncul saat pola mencurigakan, misalnya batas hampir tercapai atau laju request tinggi), atau `ALWAYS`.
- Alert dikirim jika rasio order kedaluwarsa per storefront dalam 24 jam melebihi 3 kali rata-rata 14 hari terakhir.

##### 3.1.3.5 Cart

- Cart persisten untuk guest (cookie, TTL 30 hari) dan customer; digabung saat login.
- Saat checkout, server menghitung ulang harga, promosi, pajak, dan ongkir. Jika berbeda dari tampilan cart, checkout mengembalikan `PRICE_CHANGED` dan customer melihat nilai baru sebelum order ditempatkan.
