# Kontrak R1a — 16 Audit log tenant dan ekspor data company (S10c)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.1.9](../../requirements/01-platform-tenancy.md), [3.1.2.4](../../requirements/02-identity-akses.md), [security 12.2 dan 12.4](../../security.md), kontrak R0 [`01`](../r0/01-erd-fisik-r0.md), [`03` §5.4](../r0/03-kontrak-trpc.md), dan [`05`](../r0/05-matriks-permission.md), ADR-0041, DEC-R1A-12, DEC-R1A-83, kontrak [`10` §8](10-kontrak-pembayaran.md) dan [`15`](15-kontrak-rekonsiliasi.md). FR: FR-008, FR-009. US-024. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **disetujui pemilik** 2026-12-28 (#213); §7 disetujui sebagai DEC-R1A-108–122, berurutan dengan nomor barisnya.

## 0. Lingkup

| Bagian | S10c | Lain |
|---|---|---|
| Daftar dan rincian audit log untuk tenant, dengan filter dan unduhan CSV | ✔ | |
| Audit untuk aksi sensitif R1a yang belum tercatat (§2.2) | ✔ | |
| Ekspor data company: ZIP berisi CSV dan `manifest.json`, lewat worker | ✔ | |
| Audit support grant dan break-glass | | R1b, bersama fiturnya (3.1.2.6, 12.3); daftar ini otomatis menampilkannya |
| Audit perubahan role, membership, modul, dan parameter lain | | Bersama procedure-nya; R1a belum punya layar atau procedure untuk mengubahnya (DEF-R1A-134) |
| Pembatalan oleh customer dan kedaluwarsa otomatis | | Tidak masuk audit log; sudah tercatat di riwayat order dan payment. Audit log memuat tindakan staf dan operator |
| Memindahkan ekspor akuntansi ke pekerjaan ini | | Tidak; ekspor akuntansi dan laporan tetap unduh langsung (DEF-R1A-135) |
| Ekspor data pribadi satu customer | | R1b (FR-032) |
| Penghapusan audit log menurut retensi | | Setelah OD-12 diputuskan; sampai itu tidak ada yang dihapus |

## 1. Modul

Modul baru **Audit & ekspor** memiliki `export_jobs` dan `export_objects`, membaca `audit_logs`, dan memanggil service baca modul lain untuk label dan isi berkas. Ia tidak dipanggil modul lain. Penulis `writeAudit` tetap infrastruktur bersama: setiap modul menulis auditnya sendiri di transaksi yang sama dengan perubahannya. Platform tidak dapat memilikinya, karena berkas ekspor membutuhkan hampir semua modul (architecture 7.4 diperbarui).

## 2. Penulisan audit

### 2.1 Aturan

- Ditulis di transaksi yang sama dengan perubahannya. Audit gagal → perubahannya batal [K].
- Snapshot tanpa data pribadi: tidak ada nama, email, telepon, alamat, nomor rekening penuh, atau teks alasan. Alasan hanya dicatat panjangnya; teksnya ada di dokumennya. Pengecualian yang sudah berlaku: alasan hitung ulang proyeksi (`15` §5.1), karena tidak ada dokumen lain yang menyimpannya di layar.
- **`SELF_APPROVED` di `flags`** diisi hanya bila pengecualian satu-penyetuju 3.1.2.4 benar-benar dipakai: menyetujui adjustment, opname, jurnal manual, mapping, saldo awal, atau refund, dan membayar refund (`12` §4.1). PO dan verifikasi bukti yang diunggah sendiri tetap tanpa tanda, karena aturannya memang membolehkan (DEC-R1A-64, DEC-R1A-36); keduanya tetap dapat difilter lewat aksinya. Menolak dokumen sendiri tidak ditandai (DEF-R1A-133). Baris lama tidak diubah, karena audit hanya dapat ditambah.
- `ip_hash` dan `user_agent_hash` diisi untuk permintaan lewat HTTP: HMAC-SHA256 dengan kunci `CHECKOUT_IDENTITY_HASH_KEY` dan pemisah domain `audit`, dibawa lewat konteks transaksi (menutup DEF-R1A-75). Nilainya tidak ditampilkan ke tenant; gunanya mencocokkan permintaan saat penyelidikan. Mengganti kunci itu memutus pencocokan dengan baris lama. Job dan CLI membiarkannya kosong.

### 2.2 Aksi yang ditambahkan

Aksi berikut belum tercatat sampai S10b (DEF-R1A-46, DEF-R1A-64, DEF-R1A-129). Bertanda **W** = diwajibkan 3.1.2.4 atau 3.1.1.5; selebihnya diusulkan kontrak ini (§7 #1):

| Aksi | Isi snapshot |
|---|---|
| **W** `inventory.adjustment.submitted`, `.approved`, `.rejected`, `.cancelled` | Status, nomor, gudang, jumlah baris, id posting |
| **W** `inventory.stock_count.submitted`, `.approved`, `.posted`, `.cancelled` | Status, nomor, gudang, jumlah baris selisih, id posting |
| **W** `journal.manual.submitted`, `.approved`, `.rejected`, `.cancelled`; `.reversal_submitted` saat pembalikan diajukan, `.reversed` saat pembalikan disetujui | Status, nomor, total, id jurnal yang dibalik |
| **W** `accounting.mapping.proposed`, `.approved`, `.rejected`, `.cancelled` | Purpose, akun lama dan baru |
| **W** `accounting.exported` | Jenis, rentang, dan jumlah baris (ekspor jurnal dan buku besar) |
| **W** `export.requested`, `export.downloaded`; `audit.exported` | Jenis data dan id pekerjaan; filter dan jumlah baris |
| **W** `tenant.provisioned` | Paket; satu baris tingkat tenant (`company_id` kosong), `PLATFORM_OPERATOR` tanpa `actor_id` karena CLI tidak mengenal operatornya. Menjalankan ulang provisioning yang sudah selesai tidak menulis lagi |
| `accounting.policy.approved` | Versi kebijakan dan jenis pengesahan |
| `accounting.account.created`, `.updated` | Kode, tipe, dan status |
| `accounting.cash_bank.created`, `.updated` | Kolom yang berubah; nomor rekening hanya 4 digit terakhir, nama pemilik hanya tanda "berubah" |
| `pricing.price_list.activated`, `.archived`, `.items_changed` | Status; jumlah harga yang ditambah dan ditutup, dan apakah daftarnya sedang aktif |
| `inventory.warehouse.created`, `.updated`, `.default_changed` | Kode, status, dan "dapat dijual" |
| `shipping.method.created`, `.updated` | Kode, status, dan tarif |
| `catalog.media.upload`, `.attach`, `.reorder`, `.update`, `.remove`, `.takedown` (S2d, kontrak `20` §6) | Tujuan, produk, SKU, asset; pencabutan oleh `PLATFORM_OPERATOR` |
| `cms.content.save`, `.publish`, `.archive`, `cms.seo.save` (S2d, kontrak `20` §6) | Jenis, status, dan alamat halaman; untuk SEO hanya nama pengaturan yang berubah. Tanpa isi artikel |

Tidak diaudit di R1a: perubahan katalog (produk, SKU termasuk harga dasarnya, kategori), lokasi di dalam gudang, dan pengisian hitungan opname.

## 3. Membaca audit log

### 3.1 Siapa melihat apa

| Jangkauan | Syarat | Yang terlihat |
|---|---|---|
| Tenant (Owner, Tenant Administrator, Auditor) | Grant `audit.read` `TENANT` **dan** assignment role-nya `TENANT` | Semua company di tenant, dan baris tingkat tenant, termasuk company yang bukan keanggotaannya; di company itu tanpa rincian (§3.2, DEF-R1A-137) |
| Company (Finance) | Selebihnya, dengan scope efektif minimal `COMPANY` | Hanya company aktif; filter company lain → `FORBIDDEN` (ADR-0041) |

- Scope efektif = yang lebih sempit antara grant dan assignment (matriks R0 `05` §1) [K]. Role Auditor yang diberikan untuk satu company saja hanya melihat company itu. Daftar izin di konteks permintaan tidak menyimpan scope assignment, jadi jangkauan tenant diperiksa langsung ke assignment-nya.
- Procedure memakai konteks company, karena Finance dan zona waktu membutuhkannya. Untuk jangkauan tenant, transaksi pembacaannya mengosongkan `app.company_id` dan selalu menyaring `tenant_id` secara eksplisit; tanpa itu RLS menyembunyikan baris company lain dan baris tingkat tenant.
- `companyId` diterima sebagai data filter dan diverifikasi milik tenant itu.
- R0 `03` §5.4 mensyaratkan `tenantProcedure` dan scope `TENANT`, sehingga Finance tidak dapat membukanya; ADR-0041 yang berlaku, dan procedure-nya memakai konteks company (DEF-R1A-132).

### 3.2 Rincian dan penyamaran

- **Selalu terlihat:** waktu, pelaku (nama pengguna, "Sistem", atau "Operator platform"), aksi, jenis dan nomor dokumen, company, dan tanda (`SELF_APPROVED` dan lainnya).
- **Rincian sebelum dan sesudah** hanya bila pelihat juga memegang izin baca di tabel berikut, **untuk company baris itu**, dengan scope efektif minimal `COMPANY` dan keanggotaan `ACTIVE` di company itu [K]. Izin di company aktif tidak berlaku untuk baris company lain. Tanpa izin itu barisnya tetap tampil dengan tanda "Rincian disembunyikan".

| Kelompok | Aksi | Izin rincian |
|---|---|---|
| Pesanan | `order.*`, `opening_balance.order_voided` | `order.read` |
| Pembayaran | `payment.*` | `payment.read` |
| Refund | `refund.*` | `refund.read` |
| Pengiriman | `fulfillment.*`, `shipment.*`, `config.parameter.updated` (prioritas gudang) | `fulfillment.read` |
| Stok | `inventory.*` | `inventory.read`; nilai persediaan dan harga pokok juga `inventory.cost.read` |
| Pembelian | `supplier*`, `purchase_order.*`, `goods_receipt.*` | `purchasing.read` |
| Akuntansi | `accounting.*`, `journal.*`, `opening_balance.*` selain di atas | `accounting.read` |
| Harga | `pricing.*` | `pricing.read` |
| Pengaturan toko | `shipping.method.*`, `cms.seo.save` | `storefront.read` |
| Akun customer | `customer.*` | `customer.read` |
| Katalog | `catalog.media.*` | `catalog.read` |
| Konten toko | `cms.content.*` | `cms.read` |
| Data & ekspor | `report.exported`, `audit.exported`, `export.*`, `tenant.provisioned` | `audit.read` saja |

- Aturan nilai mencakup audit hitung ulang (`15` §7): Tenant Administrator melihat siapa menghitung ulang barang apa dan perubahan stoknya, tanpa nilainya.
- **Daftar yang diizinkan, bukan yang dilarang** [K]: satu registry di kode memuat setiap aksi dengan kelompok, izin, dan kolom snapshot yang boleh keluar beserta nama awamnya. Kolom yang tidak terdaftar tidak keluar; uji gagal bila ada aksi di luar registry.
- Nomor dokumen (order, PO, penerimaan, tagihan, jurnal, adjustment, opname) dibaca lewat service modulnya. Dokumen tanpa nomor memakai potongan id.

### 3.3 Daftar

`audit.list`: `{ companyId?, actorId?, category?, action?, flag?, from, to, cursor?, limit? }`, terbaru dulu, 50 baris, paling banyak 100. Tanpa `companyId`, jangkauan tenant melihat semua company. Rentang wajib, paling lama 366 hari, menurut zona waktu company aktif. Kursor = waktu dan id.

`audit.actors` mengembalikan pengguna untuk pilihan filter: semua yang pernah menjadi anggota tenant, atau company untuk Finance, termasuk yang aksesnya sudah dicabut.

**Laporan audit bulanan** (3.1.2.4) = filter "Disetujui sendiri" untuk satu bulan. Unduhan `audit.exportCsv` memakai filter yang sama, butuh `audit.read` dan `export.create`, dibatasi 50.000 baris, dengan penyamaran §3.2 dan pelindung formula `06` §8.

Migration menambah indeks `(tenant_id, company_id, created_at DESC, id DESC)`, `(tenant_id, created_at DESC, id DESC)`, dan indeks parsial untuk baris yang punya tanda. Batas pada 1 juta baris satu tenant: halaman tanpa filter, per company, dan "Disetujui sendiri" ≤ 500 ms; filter pelaku atau kelompok yang jarang ≤ 3 detik (diukur lokal, dicatat di PR).

## 4. Isi ekspor

Satu ZIP: satu CSV per tabel, ditambah `manifest.json`. Pemohon memilih jenis data; setiap jenis hanya tersedia untuk pemegang izin bacanya di scope company (DEC-R1A-83):

| Jenis data | Izin selain `export.create` | Isi |
|---|---|---|
| Katalog | `catalog.read` | Produk, varian, SKU, barcode, satuan, konversi, kategori, merek, daftar foto (tanpa berkasnya) |
| Harga | `pricing.read` | Price list dan harganya |
| Konten toko | `cms.read` | Halaman dan artikel, versi yang sedang terbit (tanpa draf dan berkas gambar), pengaturan SEO |
| Customer | `customer.read` | Akun customer; kontak dan alamat penerima per order; nama pengirim transfer per receipt |
| Order | `order.read` | Order, baris, riwayat status, metode kirim, dan nama channel dan storefront |
| Pengiriman | `fulfillment.read` | Fulfillment, baris, shipment dan resinya, riwayat status |
| Pembayaran | `payment.read` | Payment, receipt, riwayat status, deposit saldo awal |
| Refund | `refund.read` | Refund dan riwayat status |
| Stok | `inventory.read` | Gudang, lokasi, posting, movement, saldo, reservasi, adjustment, opname |
| Nilai persediaan | `inventory.cost.read` | Ledger biaya, saldo biaya, biaya per baris fulfillment, estimasi biaya per baris order, harga pokok yang diketik di adjustment dan opname, hitung ulang, hasil rekonsiliasi selain R-11 |
| Pembelian | `purchasing.read` | Supplier termasuk kontaknya, PO, penerimaan, tagihan, pembayaran, GRNI saldo awal, titipan ongkir, tagihan ongkir per shipment, tanda "tidak akan ditagih" |
| Akuntansi | `accounting.read` dan `accounting.export.create` | Akun, kas/bank, mapping dan usulannya, periode, pengesahan kebijakan, jurnal, baris jurnal, invoice penjualan dan barisnya, dokumen saldo awal, kaitan posting stok dengan jurnal, selisih rekonsiliasi R-11 |

**Kolom yang dipindah atau tidak ikut** [K]. Berkas tidak boleh memuat apa yang disembunyikan layar dari pemegang izin jenis itu (DEF-R1A-136):

- Harga pokok (`estimated_unit_cost`, `fallback_unit_cost`, `cost_snapshots`) hanya di "Nilai persediaan".
- Nama pengirim transfer, kontak, dan alamat hanya di "Customer". `orders.snapshot` tidak pernah keluar utuh; hanya penerima, telepon, dan alamatnya yang diambil, ke "Customer".
- Angka saldo buku besar (selisih R-11) hanya di "Akuntansi", sama dengan layarnya (`15` §7).
- **Teks bebas** yang diketik staf (alasan, catatan, keterangan pengecualian) tidak ikut, karena dapat memuat nama atau telepon customer. Tiga kolom tetap ikut karena menjadi isi dokumennya: keterangan jurnal dan barisnya, nomor surat jalan, dan referensi pembayaran supplier. Layar menyebutkan ini.
- **Atribut produk, opsi varian, dan alamat gudang** tidak ikut: isinya JSON dengan kunci bebas, sehingga tidak dapat diputuskan per kunci (DEC-R1A-124, pemilik 2026-12-29).
- **Tidak pernah ikut:** rekening bank customer dan supplier, berkas bukti, hash, token, dan kunci. Nomor rekening kas/bank company sendiri hanya 4 digit terakhir, tanpa nama pemiliknya.
- **Tabel yang tidak ikut:** data berkas bukti bayar dan bukti refund, audit log (punya unduhan sendiri, §3.3), data tenant, company, cabang, dan paket, versi kebijakan posting, pengguna dan role, sesi, keranjang, pengaturan modul dan domain, redirect, notifikasi, idempotency, outbox, dan tabel penghitung atau antrean internal.

Satu registry di kode memutuskan **setiap** tabel dan kolom schema: ikut di jenis mana, atau tidak ikut dan alasannya. Kolom jsonb diputuskan per kunci. Uji membandingkannya dengan schema dan gagal bila ada yang belum diputuskan [K].

- Setiap baris membawa id-nya dan id rujukannya, sehingga berkas dapat digabungkan.
- **CSV:** UTF-8 dengan BOM, koma, RFC 4180, desimal titik, waktu ISO 8601 UTC. Teks yang diawali `=`, `+`, `-`, `@`, tab, atau CR diberi apostrof di depannya; `manifest.json` menyebutkannya.
- **`manifest.json`:** versi format, company, waktu snapshot, peminta (id), jenis data, dan per berkas: nama, jumlah baris, kolom, dan SHA-256.
- Semua berkas dibaca dalam **satu transaksi `REPEATABLE READ`**, sehingga angkanya saling cocok.

## 5. Pekerjaan ekspor

### 5.1 Data (migration `0031_export_jobs`)

- `export_jobs`: `requested_by`, `datasets`, `status`, `claimed_until`, `attempts`, `finished_at`, `expires_at`, `object_key`, `size_bytes`, `row_count`, `error_code`, `deleted_at`.
- `export_objects`: satu baris per percobaan yang akan mengunggah, dengan `object_key` dan `deleted_at`. Ditulis dan di-commit **sebelum** mengunggah, sehingga tidak ada berkas di bucket yang tidak dikenal database [K].

RLS company `FORCE`, FK komposit, grant minimal per kolom; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

| Dari | Ke | Aturan |
|---|---|---|
| — | `QUEUED` | `export.request`. Paling banyak satu `QUEUED`/`RUNNING` per company, unik parsial [K]; permintaan kedua → `CONFLICT` `EXPORT_IN_PROGRESS` |
| `QUEUED` | `RUNNING` | Klaim 30 menit, paling banyak 3 percobaan, dengan pagar percobaan seperti `15` §4 |
| `RUNNING` | `READY` | Berkas sudah ada di bucket; `expires_at` = selesai + 24 jam |
| `RUNNING` | `FAILED` | Langsung final: `PERMISSION_REVOKED`, `TOO_LARGE`, `TIMEOUT`, `STORAGE_NOT_CONFIGURED`. Setelah 3 percobaan: `INTERNAL` |
| `READY` | `EXPIRED` | Lewat `expires_at` |

### 5.2 Menjalankan

1. Klaim. Bucket belum dikonfigurasi → `STORAGE_NOT_CONFIGURED` tanpa membaca data. Lalu periksa pemohon: user, membership tenant, dan membership company `ACTIVE`, dan izin setiap jenis data dengan scope efektif minimal `COMPANY`. Pembacaan assignment dilakukan tanpa konteks company, supaya assignment `TENANT` terlihat. Tidak lulus → `PERMISSION_REVOKED`, tanpa berkas [K].
2. Baca dan tulis ZIP ke berkas sementara, bertahap per kursor. Batas 12 menit → `TIMEOUT`; ZIP lebih dari 2 GB → `TOO_LARGE`. Transaksi bacanya ditutup sebelum langkah berikutnya, karena panggilan ke luar di dalam transaksi dilarang.
3. Catat `export_objects`, lalu unggah sebagai aliran ke `exports/{tenant}/{company}/{job}/{percobaan}.zip`. Batas 10 menit. Kunci berbeda per percobaan, sehingga percobaan lama tidak dapat menimpa hasil yang sudah `READY`.
4. Tulis `READY` di balik pagar percobaan. Percobaan yang kalah menghapus objeknya sendiri.

- Percobaan yang gagal diulang 1 menit kemudian, seperti rekonsiliasi.
- Berkas sementara selalu dihapus, juga saat gagal; sisa dari proses yang mati dihapus saat worker mulai.
- **Pembersihan** setiap jam: objek milik pekerjaan `EXPIRED`, dan objek percobaan yang bukan hasil akhir dan klaimnya sudah lewat. Penghapusan yang gagal diulang. Berkas karena itu dapat bertahan sampai ±25 jam. Job terjadwal melewatkan tenant yang ditangguhkan, jadi bucket production **wajib** punya aturan hapus otomatis 2 hari untuk awalan `exports/`; pemilik memasangnya bersama bucketnya, dan checklist rilis 13.4 memeriksanya.
- **Giliran.** Berjalan di loop dan pool worker yang sama dengan rekonsiliasi, supaya kedaluwarsa pesanan dan email tidak tertahan dan koneksi database tidak bertambah. Setiap putaran mengerjakan antrean rekonsiliasi, lalu satu ekspor yang paling lama menunggu di seluruh tenant.
- **Memori.** ZIP memakai pustaka `yazl` (MIT, satu dependensi), dan `ObjectStore` ditambah unggahan aliran dengan ukuran yang diketahui; adapter S3 dipindah ke paket yang dipakai api dan worker. Batas memori worker dinaikkan dari 128 MB ke 256 MB, karena proses kosongnya sudah memakai ±120 MB; kenaikan selama ekspor ≤ 40 MB.
- **Konfigurasi.** Worker membaca `OBJECT_STORAGE_*` yang sama dengan api. Bila kosong, worker tetap berjalan, mencatat galat saat mulai, dan ekspor berakhir `STORAGE_NOT_CONFIGURED`; kedaluwarsa pesanan dan email tidak boleh berhenti karena ekspor. Api tanpa bucket (development) menjawab `export.request` dengan `INTEGRATION_NOT_CONFIGURED`.
- Event `export.completed` (architecture 7.7.3). Tanpa email; layar memantau statusnya.

### 5.3 Mengunduh

- `export.downloadUrl` adalah mutation: memberi signed URL berumur 5 menit setiap kali tombol ditekan, selama pekerjaan `READY` dan belum lewat 24 jam. Setiap pemberian URL diaudit lebih dulu; paling banyak 10 per pekerjaan per jam.
- Hanya pemohonnya yang dapat mengunduh, dan pemeriksaan §5.2 butir 1 diulang saat itu [K]. Pemegang `export.create` lain melihat pekerjaannya di riwayat tanpa tombol unduh.
- 3.1.1.9 menulis "signed URL yang kedaluwarsa dalam 24 jam"; URL sepanjang itu dapat diteruskan ke siapa pun tanpa jejak. Berkasnya yang berumur 24 jam, URL-nya 5 menit seperti berkas sensitif lain (DEF-R1A-130).

## 6. Procedure dan layar

| Procedure | Permission |
|---|---|
| `audit.list`, `audit.actors` | `audit.read` (§3.1) |
| `audit.exportCsv` | `audit.read` dan `export.create` |
| `export.options` (jenis data yang boleh dipilih pemohon) | `export.create` |
| `export.request` | `export.create` dan izin setiap jenis data; `idempotencyKey` |
| `export.list` | `export.create` |
| `export.downloadUrl` (mutation) | `export.create`, izin setiap jenis data, dan pemohonnya sendiri |

api.md 10.5 menulis `export.create` sebagai nama procedure; itu nama permission. Procedure-nya `export.request`.

**SCR-033**, menu baru "Audit & data":

- **Audit log:** filter tanggal (bawaan 7 hari), kelompok, pelaku, dan "Disetujui sendiri"; company bila memegang scope tenant. Setiap baris menulis kalimat awam ("Fina menyetujui refund untuk SO-2026-000123"), dibuka untuk rincian sebelum dan sesudah.
- **Ekspor data:** pilihan jenis data dengan penjelasan isinya. Jenis yang tidak boleh dibaca tampil nonaktif dengan alasannya. "Customer" dan "Pembelian" (kontak supplier) diberi peringatan data pribadi. Riwayat pekerjaan, status, ukuran, sisa waktu, dan tombol unduh.

Menu tampil untuk pemegang `audit.read` atau `export.create`; setiap tab menurut izinnya.

## 7. Keputusan kontrak (disetujui pemilik DEC-R1A-108–122)

| # | Aturan | Nilai | Alasan |
|---|---|---|---|
| 1 | Aksi yang belum tercatat | Dicatat mulai rilis ini (§2.2), termasuk pengaturan yang tidak diwajibkan sumber: rekening kas/bank, akun, gudang, tarif kirim, price list | Pengaturan itu mengarahkan uang atau harga. Riwayat lama tidak diisi mundur: untuk dokumen, pelakunya ada di dokumennya; untuk pengaturan, pengubah sebelum rilis ini **tidak dapat diketahui**. Production belum live |
| 2 | Yang tidak diaudit | Katalog termasuk harga dasar SKU, lokasi dalam gudang, dan tindakan customer | Jumlahnya besar dan bukan aksi sensitif 3.1.2.4. Perubahan harga di price list tetap tercatat |
| 3 | Rincian audit | Hanya dengan izin baca modulnya di company itu; nilai persediaan dengan `inventory.cost.read` | Tanpa ini `audit.read` menjadi jalan pintas ke angka yang tidak boleh dibaca. Tenant Administrator tetap melihat siapa melakukan apa |
| 4 | Laporan audit bulanan | Filter "Disetujui sendiri" ditambah unduhan CSV | Memenuhi 3.1.2.4 tanpa laporan terpisah. Auditor membacanya di layar, tetapi tidak dapat mengunduh karena matriks tidak memberinya `export.create` |
| 5 | PO yang disetujui pembuatnya, dan bukti bayar yang dicatat pengunggahnya | Tidak masuk "Disetujui sendiri" | Memang diizinkan (DEC-R1A-64, DEC-R1A-36); memasukkannya menenggelamkan pengecualian sebenarnya |
| 6 | Alamat IP di audit | Hanya hash, tidak ditampilkan | IP termasuk data pribadi (12.4) |
| 7 | Bentuk hasil ekspor | Satu ZIP berisi CSV dan manifest | Satu unduhan; isinya terbuka di Excel tanpa alat khusus |
| 8 | Data pribadi customer | Hanya di jenis "Customer", dengan izin `customer.read`. Role bawaan yang dapat mengunduhnya: Owner, Tenant Administrator, Finance, dan **Inventory Manager** | Ekspor order untuk analisis tidak perlu membawa kontak dan alamat. Daftar role ini mengikuti matriks yang sudah berlaku |
| 9 | Kontak supplier | Ikut di "Pembelian" | Pemegang `purchasing.read` sudah melihatnya di layar |
| 10 | Alasan dan catatan yang diketik staf | Tidak ikut diekspor, kecuali keterangan jurnal, nomor surat jalan, dan referensi pembayaran supplier; keterangan jurnal dapat memuat nama customer bila staf mengetiknya | Dapat memuat nama atau telepon customer, dan tidak dapat disaring otomatis. Akibatnya ekspor bukan salinan lengkap; teksnya tetap ada di layar |
| 11 | Rekening bank | Rekening customer dan supplier tidak ikut; rekening company sendiri 4 digit terakhir | Tidak dibutuhkan untuk memindahkan data, dan paling merugikan bila bocor |
| 12 | Umur hasil | Berkas 24 jam (terhapus paling lambat ±25 jam), URL 5 menit, setiap unduhan diaudit | Sesuai batas 24 jam di 3.1.1.9 dan batas URL di 12.4. **Pekerjaan pemilik:** memasang aturan hapus otomatis 2 hari di bucket untuk awalan `exports/`; tanpa itu berkas milik tenant yang ditangguhkan tidak terhapus |
| 13 | Siapa mengunduh | Hanya pemohonnya | Isi berkas mengikuti izin pemohon; orang lain dapat meminta ekspornya sendiri |
| 14 | Tempat berjalan | Loop worker rekonsiliasi, satu ekspor aktif per company | Tanpa koneksi database tambahan. Ekspor menunggu semua pekerjaan di depannya: biasanya beberapa menit, lebih lama bila banyak company mengantre bersamaan. Sebaliknya, pemeriksaan stok harian dapat mundur sampai ±22 menit karena ekspor yang sedang berjalan |
| 15 | Company yang bukan keanggotaannya | Owner, Tenant Administrator, dan Auditor melihat siapa melakukan apa di semua company tenant; rinciannya hanya di company tempat ia menjadi anggota | 3.1.1.9 memberi mereka audit log seluruh tenant, sedangkan layar lain mensyaratkan keanggotaan |

## 8. Acceptance test

| ID | Isi |
|---|---|
| AT-AUD-01 | Setiap aksi §2.2 menulis satu baris di transaksi yang sama; audit yang gagal membatalkan perubahannya; `SELF_APPROVED` ada pada persetujuan dengan pengecualian dan tidak ada pada PO, verifikasi bukti sendiri, atau penolakan sendiri; provisioning ulang tidak menulis lagi [K] |
| AT-AUD-02 | Data uji memakai nilai penanda untuk nama, email, telepon, alamat, nomor rekening, dan alasan. Setelah skenario yang menjalankan setiap aksi, tidak ada penanda di snapshot mana pun selain alasan hitung ulang, dan setiap kunci snapshot ada di registry [K] |
| AT-AUD-03 | Finance hanya melihat company-nya; Owner, Tenant Administrator, dan Auditor melihat seluruh tenant dan baris tingkat tenant; role Auditor yang diberikan untuk satu company hanya melihat company itu; tenant lain tidak pernah terlihat [K] |
| AT-AUD-04 | Rincian tersembunyi tanpa izin modulnya, juga bila izin itu hanya ada di company lain atau pelihat bukan anggota company-nya; nilai persediaan tersembunyi tanpa `inventory.cost.read`, juga di CSV; kolom di luar registry tidak keluar [K] |
| AT-AUD-05 | Filter, kursor pada waktu yang sama, batas rentang, pelaku yang aksesnya sudah dicabut, unduhan CSV, `ip_hash`, dan batas waktu §3.3 |
| AT-EXP-01 | Isi ZIP cocok dengan database: jumlah baris, SHA-256 di manifest, dan total jurnal, movement, serta ledger biaya sama dengan sumbernya walau ada posting selama ekspor [K] |
| AT-EXP-02 | Jenis data tanpa izin ditolak. Akun nonaktif, membership dicabut, atau izin dicabut sebelum pekerjaan mulai → `PERMISSION_REVOKED`; sebelum unduhan → ditolak. Owner dengan assignment `TENANT` berhasil. Orang lain tidak dapat mengunduh; company lain tidak terlihat [K] |
| AT-EXP-03 | Untuk setiap role bawaan pemegang `export.create`: ekspor semua jenis yang boleh, lalu periksa berkasnya tanpa penanda data yang disembunyikan layar dari role itu (harga pokok, saldo buku besar, nama pengirim, kontak, alamat, rekening, dan teks bebas selain tiga kolom §4). Setiap tabel dan kolom schema ada di registry [K] |
| AT-EXP-04 | Penjaga DB `export_jobs` dan `export_objects`: transisi, RLS, FK, grant; satu pekerjaan aktif per company; `idempotencyKey` yang sama mengembalikan pekerjaan yang sama [K] |
| AT-EXP-05 | Klaim kedaluwarsa diulang; 3 kegagalan → `INTERNAL`; `TIMEOUT` dan `TOO_LARGE` tidak diulang; percobaan lama yang selesai belakangan tidak mengubah hasil dan objeknya terhapus; proses mati sesudah mengunggah → objeknya dibersihkan [K] |
| AT-EXP-06 | Setelah 24 jam: `EXPIRED`, objek terhapus, unduhan ditolak; penghapusan yang gagal diulang; batas unduhan §5.3 |
| AT-EXP-07 | Tanpa bucket: worker tetap menjalankan pekerjaan lain, ekspor `STORAGE_NOT_CONFIGURED`; api development menjawab `INTEGRATION_NOT_CONFIGURED`. Ekspor tidak membuat rekonsiliasi terlewat, dan sebaliknya |
| AT-EXP-08 | Kenaikan memori worker selama ekspor 1 juta movement ≤ 40 MB (diukur lokal, dicatat di PR); pelindung formula dan pengutipan CSV |

## 9. Urutan PR kode

1. Audit untuk aksi §2.2, registry aksi, indeks `audit_logs` (migration `0030_audit_read`), `audit.*`, dan layar Audit log.
2. Pekerjaan ekspor (migration `0031_export_jobs`), penyimpanan, registry kolom, `export.*`, layar Ekspor data, dan pembaruan deployment 13.2, 13.3.3, dan 13.4.
