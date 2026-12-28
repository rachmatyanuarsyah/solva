# Kontrak R1a — 16 Audit log tenant dan ekspor data company (S10c)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.1.9](../../requirements/01-platform-tenancy.md), [3.1.2.4](../../requirements/02-identity-akses.md), [security 12.2 dan 12.4](../../security.md), kontrak R0 [`01`](../r0/01-erd-fisik-r0.md), [`03` §5.4](../r0/03-kontrak-trpc.md), dan [`05`](../r0/05-matriks-permission.md), ADR-0041, DEC-R1A-12, DEC-R1A-83, kontrak [`10` §8](10-kontrak-pembayaran.md) dan [`15`](15-kontrak-rekonsiliasi.md). FR: FR-008, FR-009. US-024. Bila kontrak ini bertentangan dengan sumber itu, sumbernya yang berlaku dan pertentangannya dicatat sebagai DEF di [`03`](03-doc-defects-r1a.md).
>
> Status: **menunggu persetujuan pemilik**. §7 diajukan sebagai DEC-R1A-108–118, berurutan dengan nomor barisnya.

## 0. Lingkup

| Bagian | S10c | Lain |
|---|---|---|
| Daftar dan rincian audit log untuk tenant, dengan filter dan unduhan CSV | ✔ | |
| Audit untuk aksi sensitif R1a yang belum tercatat (§2.2) | ✔ | |
| Ekspor data company: ZIP berisi CSV dan `manifest.json`, lewat worker | ✔ | |
| Audit support grant dan break-glass | | R1b, bersama fiturnya (3.1.2.6, 12.3); daftar ini otomatis menampilkannya |
| Audit perubahan role, membership, modul, dan parameter lain | | Bersama procedure-nya; R1a belum punya layar atau procedure untuk mengubahnya (DEF-R1A-134) |
| Ekspor data pribadi satu customer | | R1b (FR-032) |
| Penghapusan audit log menurut retensi | | Setelah OD-12 diputuskan; sampai itu tidak ada yang dihapus |

## 1. Modul

Modul baru **Audit & ekspor** memiliki `export_jobs`, membaca `audit_logs`, dan memanggil service baca modul lain untuk label dan isi berkas. Ia tidak dipanggil modul lain. Penulis `writeAudit` tetap infrastruktur bersama: setiap modul menulis auditnya sendiri di transaksi yang sama dengan perubahannya. Platform tidak dapat memilikinya, karena berkas ekspor membutuhkan hampir semua modul (architecture 7.4 diperbarui).

## 2. Penulisan audit

### 2.1 Aturan

- Ditulis di transaksi yang sama dengan perubahannya. Audit gagal → perubahannya batal [K].
- Snapshot tanpa data pribadi: tidak ada nama, email, telepon, alamat, nomor rekening penuh, atau teks alasan. Alasan hanya dicatat panjangnya; teksnya ada di dokumennya. Pengecualian yang sudah berlaku: alasan hitung ulang proyeksi (`15` §5.1), karena tidak ada dokumen lain yang menyimpannya di layar.
- Persetujuan oleh pembuatnya sendiri ditandai `SELF_APPROVED` di `flags`, untuk semua modul (DEF-R1A-133). Baris lama tidak diubah, karena audit hanya dapat ditambah.
- `ip_hash` dan `user_agent_hash` diisi untuk permintaan dari staf dan customer: HMAC-SHA256 dengan kunci `CHECKOUT_IDENTITY_HASH_KEY` dan pemisah domain `audit`, dibawa lewat konteks transaksi (menutup DEF-R1A-75). Nilainya tidak ditampilkan ke tenant; gunanya mencocokkan permintaan saat penyelidikan. Job sistem membiarkannya kosong.

### 2.2 Aksi yang ditambahkan

3.1.2.4 mewajibkan audit untuk aksi berikut, tetapi sampai S10b belum ada (DEF-R1A-46, DEF-R1A-64, DEF-R1A-129):

| Aksi | Isi snapshot |
|---|---|
| `inventory.adjustment.submitted`, `.approved`, `.rejected` | Status, nomor, gudang, jumlah baris, id posting |
| `inventory.stock_count.approved`, `.posted`, `.cancelled` | Status, nomor, gudang, jumlah baris selisih, id posting |
| `journal.manual.submitted`, `.approved`, `.rejected`, `.reversed` | Status, nomor, total, id jurnal yang dibalik |
| `accounting.mapping.proposed`, `.approved`, `.rejected`, `.cancelled` | Purpose, akun lama dan baru |
| `accounting.policy.approved` | Versi kebijakan dan jenis pengesahan |
| `accounting.account.created`, `.updated` | Kode, tipe, dan status |
| `accounting.cash_bank.created`, `.updated` | Kolom yang berubah; nomor rekening hanya 4 digit terakhir, nama pemilik hanya tanda "berubah" |
| `accounting.exported` | Jenis, rentang, dan jumlah baris (ekspor jurnal dan buku besar) |
| `pricing.price_list.activated`, `.archived` | Status dan jumlah harga |
| `inventory.warehouse.created`, `.updated` | Kode, status, dan "dapat dijual" |
| `shipping.method.created`, `.updated` | Kode, status, dan tarif |
| `tenant.provisioned` | Paket, pelaku `PLATFORM_OPERATOR` (3.1.1.5: provisioning tercatat di audit log) |
| `audit.exported` | Filter dan jumlah baris |
| `export.requested`, `export.downloaded` | Jenis data dan id pekerjaan (§5) |

Perubahan katalog (produk, SKU, kategori, foto) tidak diaudit di R1a: bukan aksi sensitif 3.1.2.4 dan jumlahnya besar.

## 3. Membaca audit log

### 3.1 Siapa melihat apa

| Pemegang `audit.read` | Yang terlihat |
|---|---|
| Scope `TENANT` (Owner, Tenant Administrator, Auditor) | Semua company di tenant, dan baris tingkat tenant tanpa company |
| Scope `COMPANY` (Finance) | Hanya company aktif; filter company lain → `FORBIDDEN` (ADR-0041) |

R0 `03` §5.4 mensyaratkan scope `TENANT` untuk seluruh procedure, sehingga Finance tidak dapat membukanya; ADR-0041 yang berlaku (DEF-R1A-132).

### 3.2 Rincian dan penyamaran

- **Selalu terlihat:** waktu, pelaku (nama pengguna; "Sistem", "Customer", atau "Operator platform"), aksi, jenis dan nomor dokumen, company, dan tanda (`SELF_APPROVED` dan lainnya).
- **Rincian sebelum dan sesudah** hanya untuk yang juga memegang izin baca modulnya di company itu: aksi order butuh `order.read`, refund `refund.read`, pembayaran `payment.read`, akuntansi dan saldo awal `accounting.read`, dan seterusnya. Tanpa izin itu barisnya tetap tampil dengan tanda "Rincian disembunyikan".
- **Nilai persediaan dan harga pokok** di dalam rincian juga butuh `inventory.cost.read`. Ini mencakup audit hitung ulang (`15` §7), sehingga Tenant Administrator melihat siapa menghitung ulang barang apa dan perubahan stoknya, tanpa nilainya.
- **Daftar yang diizinkan, bukan yang dilarang** [K]: server hanya mengeluarkan kolom snapshot yang terdaftar, dengan nama awam. Kolom baru yang belum didaftarkan tidak keluar; uji gagal bila ada aksi tanpa pendaftaran.
- Nomor dokumen (order, PO, penerimaan, tagihan, jurnal, adjustment, opname) dibaca lewat service modulnya. Dokumen yang tidak punya nomor memakai potongan id.

### 3.3 Daftar

`audit.list`: `{ companyId?, actorId?, category?, action?, flag?, from, to, cursor?, limit? }`, terbaru dulu, 50 baris, paling banyak 100. Rentang wajib, paling lama 366 hari, menurut zona waktu company aktif. `category` = kelompok modul, supaya pengguna tidak perlu hafal nama aksi. Kursor = waktu dan id.

`audit.actors` mengembalikan pengguna untuk pilihan filter: pemegang membership tenant, atau company untuk Finance.

**Laporan audit bulanan** (3.1.2.4) = filter tanda `SELF_APPROVED` untuk satu bulan. Unduhan `audit.exportCsv` memakai filter yang sama, butuh `audit.read` dan `export.create`, dibatasi 50.000 baris, dengan penyamaran §3.2 dan pelindung formula `06` §8.

Migration menambah indeks `(tenant_id, company_id, created_at DESC, id DESC)`. Batas: halaman mana pun ≤ 500 ms pada 1 juta baris audit satu tenant (diukur lokal, dicatat di PR).

## 4. Isi ekspor

Satu ZIP: satu CSV per tabel, ditambah `manifest.json`. Pemohon memilih jenis data; setiap jenis hanya tersedia untuk pemegang izin bacanya di scope company (DEC-R1A-83):

| Jenis data | Izin selain `export.create` | Berkas |
|---|---|---|
| Katalog | `catalog.read` | Produk, SKU, barcode, satuan, konversi, kategori, merek |
| Harga | `pricing.read` | Price list dan harganya |
| Gudang | `inventory.read` | Gudang dan lokasi |
| Customer | `customer.read` | Akun customer (nama, email, telepon) dan penerima per order (alamat) |
| Order | `order.read` | Order, baris, riwayat status; tanpa kontak dan alamat |
| Pengiriman | `fulfillment.read` | Fulfillment, baris, shipment |
| Pembayaran | `payment.read` | Payment dan receipt; tanpa berkas bukti |
| Refund | `refund.read` | Refund; tanpa rekening tujuan |
| Stok | `inventory.read` | Movement, saldo, reservasi aktif, adjustment, opname |
| Nilai persediaan | `inventory.cost.read` | Ledger biaya dan saldo biaya |
| Pembelian | `purchasing.read` | Supplier, PO, penerimaan, tagihan, pembayaran; tanpa rekening supplier |
| Akuntansi | `accounting.read` dan `accounting.export.create` | Akun, kas/bank, mapping, periode, jurnal, baris jurnal, invoice penjualan |

- **Tidak pernah ikut** [K]: hash, token, kunci, rekening bank customer dan supplier, berkas bukti, idempotency, outbox, sesi, dan log notifikasi. Nomor rekening kas/bank company sendiri hanya 4 digit terakhir.
- Setiap tabel memakai daftar kolom eksplisit. Kolom baru di database tidak ikut sebelum didaftarkan; uji membandingkan daftar itu dengan schema dan gagal bila ada kolom yang belum diputuskan "ikut" atau "tidak".
- Setiap baris membawa id-nya dan id rujukannya, sehingga berkas dapat digabungkan.
- **CSV:** UTF-8 dengan BOM, koma, RFC 4180, desimal titik, waktu ISO 8601 UTC. Teks yang diawali `=`, `+`, `-`, `@`, tab, atau CR diberi apostrof di depannya; `manifest.json` menyebutkannya.
- **`manifest.json`:** versi format, company, waktu snapshot, peminta (id), jenis data, dan per berkas: nama, jumlah baris, kolom, dan SHA-256.
- Semua berkas dibaca dalam **satu transaksi `REPEATABLE READ`**, sehingga angkanya saling cocok.

## 5. Pekerjaan ekspor

### 5.1 Data (migration `0030_audit_export`)

`export_jobs`: `requested_by`, `datasets`, `status`, `claimed_until`, `attempts`, `finished_at`, `expires_at`, `object_key`, `size_bytes`, `row_count`, `error_code`, `deleted_at`. RLS company `FORCE`, FK komposit, grant minimal per kolom; tanpa `BYPASSRLS`, `SECURITY DEFINER`, atau permission baru.

| Dari | Ke | Aturan |
|---|---|---|
| — | `QUEUED` | `export.request`; paling banyak satu `QUEUED`/`RUNNING` per company, unik parsial [K] |
| `QUEUED` | `RUNNING` | Klaim 15 menit, paling banyak 3 percobaan, dengan pagar percobaan seperti `15` §4 |
| `RUNNING` | `READY` | Berkas sudah ada di bucket; `expires_at` = selesai + 24 jam |
| `RUNNING` | `FAILED` | `INTERNAL` atau `TOO_LARGE` |
| `READY` | `EXPIRED` | Lewat `expires_at`; objek dihapus, lalu `deleted_at` diisi. Penghapusan gagal → dicoba lagi |

### 5.2 Menjalankan

- Worker menjalankannya di loop dan pool yang sama dengan rekonsiliasi, satu pekerjaan pada satu waktu, sehingga tidak menahan kedaluwarsa pesanan atau email dan tidak menambah koneksi database.
- Baris dibaca bertahap dan ZIP ditulis ke berkas sementara, lalu diunggah sebagai aliran, karena batas memori worker 128 MB. Berkas sementara selalu dihapus. Batas ukuran 2 GB → `TOO_LARGE`; batas waktu 12 menit seperti `15` §4.
- Izin pemohon diperiksa lagi saat pekerjaan mulai. Izin yang sudah dicabut → `FAILED` dengan `PERMISSION_REVOKED`, tanpa berkas [K].
- Event `export.completed` (architecture 7.7.3). Tanpa email; layar memantau statusnya.
- Worker membutuhkan `OBJECT_STORAGE_*` yang sama dengan api. Production: worker gagal start bila kosong, sama dengan api. Development tanpa bucket: `export.request` menjawab `INTEGRATION_NOT_CONFIGURED`.

### 5.3 Mengunduh

- `export.downloadUrl` memberi signed URL berumur 5 menit setiap kali tombol ditekan, selama pekerjaan `READY` dan belum lewat 24 jam. Setiap pemberian URL diaudit lebih dulu.
- Hanya pemohonnya yang dapat mengunduh, dan izinnya diperiksa lagi saat itu [K]. Pemegang `export.create` lain melihat pekerjaannya di riwayat tanpa tombol unduh.
- 3.1.1.9 menulis "signed URL yang kedaluwarsa dalam 24 jam"; URL sepanjang itu dapat diteruskan ke siapa pun tanpa jejak. Berkasnya yang berumur 24 jam, URL-nya 5 menit seperti berkas sensitif lain (DEF-R1A-130).

## 6. Procedure dan layar

| Procedure | Permission |
|---|---|
| `audit.list`, `audit.actors` | `audit.read` (§3.1) |
| `audit.exportCsv` | `audit.read` dan `export.create` |
| `export.options` (jenis data yang boleh dipilih pemohon) | `export.create` |
| `export.request` | `export.create` dan izin setiap jenis data; `idempotencyKey` |
| `export.list` | `export.create` |
| `export.downloadUrl` | `export.create`, izin setiap jenis data, dan pemohonnya sendiri |

api.md 10.5 menulis `export.create` sebagai nama procedure; itu nama permission. Procedure-nya `export.request`.

**SCR-033**, menu baru "Audit & data":

- **Audit log:** filter tanggal (bawaan 7 hari), kelompok, pelaku, dan "Disetujui sendiri"; company bila memegang scope tenant. Setiap baris menulis kalimat awam ("Fina menyetujui refund untuk SO-2026-000123"), dibuka untuk rincian sebelum dan sesudah.
- **Ekspor data:** pilihan jenis data dengan penjelasan isinya. Jenis yang tidak boleh dibaca tampil nonaktif dengan alasannya. "Customer" diberi peringatan data pribadi. Riwayat pekerjaan, status, ukuran, sisa waktu, dan tombol unduh.

Menu tampil untuk pemegang `audit.read` atau `export.create`; setiap tab menurut izinnya.

## 7. Keputusan kontrak (diajukan sebagai DEC-R1A-108–118)

| # | Aturan | Nilai | Alasan |
|---|---|---|---|
| 1 | Audit untuk aksi yang belum tercatat | Ditambah sekarang (§2.2); riwayat sebelum rilis ini tidak diisi mundur | Diwajibkan 3.1.2.4. Production belum live, dan pelaku serta waktunya tetap ada di dokumennya |
| 2 | Perubahan katalog | Tidak diaudit di R1a | Bukan aksi sensitif dan jumlahnya besar |
| 3 | Rincian audit | Hanya dengan izin baca modulnya; nilai persediaan dengan `inventory.cost.read` | Tanpa ini `audit.read` menjadi jalan pintas ke angka yang tidak boleh dibaca. Tenant Administrator tetap melihat siapa melakukan apa |
| 4 | Laporan audit bulanan | Filter "Disetujui sendiri" ditambah unduhan CSV | Memenuhi 3.1.2.4 tanpa laporan terpisah |
| 5 | Alamat IP di audit | Hanya hash, tidak ditampilkan | IP termasuk data pribadi (12.4) |
| 6 | Bentuk hasil ekspor | Satu ZIP berisi CSV dan manifest | Satu unduhan; isinya terbuka di Excel tanpa alat khusus |
| 7 | Data pribadi di ekspor | Hanya di jenis "Customer", dengan izin `customer.read` | Ekspor order untuk analisis tidak perlu membawa kontak dan alamat |
| 8 | Rekening bank di ekspor | Rekening customer dan supplier tidak ikut; rekening company sendiri 4 digit terakhir | Tidak dibutuhkan untuk memindahkan data, dan paling merugikan bila bocor |
| 9 | Umur hasil | Berkas 24 jam, URL 5 menit, setiap unduhan diaudit | Sesuai batas 24 jam di 3.1.1.9 dan batas URL di 12.4 |
| 10 | Siapa mengunduh | Hanya pemohonnya | Isi berkas mengikuti izin pemohon; orang lain dapat meminta ekspornya sendiri |
| 11 | Tempat berjalan | Loop worker rekonsiliasi, satu pekerjaan per company | Tanpa koneksi database tambahan; ekspor dan rekonsiliasi saling menunggu paling lama ±12 menit |

## 8. Acceptance test

| ID | Isi |
|---|---|
| AT-AUD-01 | Setiap aksi §2.2 menulis satu baris di transaksi yang sama; audit yang gagal membatalkan perubahannya; persetujuan sendiri bertanda `SELF_APPROVED` [K] |
| AT-AUD-02 | Tidak ada nama, email, telepon, alamat, nomor rekening penuh, atau teks alasan di snapshot mana pun setelah seluruh suite integrasi, kecuali alasan hitung ulang (§2.1) [K] |
| AT-AUD-03 | Finance hanya melihat company-nya; Owner, Tenant Administrator, dan Auditor melihat seluruh tenant dan baris tingkat tenant; tenant lain tidak pernah terlihat [K] |
| AT-AUD-04 | Rincian tersembunyi tanpa izin modulnya; nilai persediaan tersembunyi tanpa `inventory.cost.read`, juga di CSV; kolom yang belum terdaftar tidak keluar [K] |
| AT-AUD-05 | Filter, kursor pada waktu yang sama, batas rentang, unduhan CSV, dan batas waktu §3.3 |
| AT-EXP-01 | Isi ZIP cocok dengan database: jumlah baris, SHA-256 di manifest, dan total jurnal, movement, serta ledger biaya sama dengan sumbernya walau ada posting selama ekspor [K] |
| AT-EXP-02 | Jenis data tanpa izin ditolak; izin yang dicabut sebelum pekerjaan mulai atau sebelum unduhan menolak keduanya; orang lain tidak dapat mengunduh; company lain tidak terlihat [K] |
| AT-EXP-03 | Kolom terlarang §4 tidak ada di berkas mana pun; setiap kolom schema sudah diputuskan ikut atau tidak [K] |
| AT-EXP-04 | Satu pekerjaan per company; klaim kedaluwarsa diulang; 3 kegagalan → `FAILED`; percobaan lama tidak menulis hasil; berkas sementara dan objek yatim terhapus |
| AT-EXP-05 | Setelah 24 jam: `EXPIRED`, objek terhapus, unduhan ditolak; penghapusan yang gagal diulang |
| AT-EXP-06 | Memori worker selama ekspor 1 juta movement di bawah batas 128 MB (diukur lokal, dicatat di PR); pelindung formula dan pengutipan CSV |

## 9. Urutan PR kode

1. Migration `0030`, audit untuk aksi §2.2, `audit.*`, dan layar Audit log.
2. Pekerjaan ekspor, penyimpanan, `export.*`, dan layar Ekspor data.
