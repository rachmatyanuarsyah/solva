# Kontrak R1a — 20 CMS, media, dan SEO storefront (S2d)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.18](../../requirements/18-cms-seo-customer-care.md), [seo 15](../../seo.md), [deployment 13.6](../../deployment.md), [security 12](../../security.md), [data-model 9](../../data-model.md), kontrak [`08`](08-erd-storefront.md) dan [`17`](17-kontrak-analytics.md). FR: FR-023 (sisa), FR-129, FR-130 (sisa), FR-133. Layar: SCR-016 (gambar produk), SCR-031 (CMS).
>
> Status: **disetujui pemilik produk 2027-01-02** (DEC-R1A-168–176), termasuk [ADR-0051](../../adr/0051-pengolahan-gambar-dengan-sharp-di-worker.md).

## 0. Lingkup

| Bagian | S2d | Di luar S2d |
|---|---|---|
| Unggah gambar produk, rendition WebP/AVIF, `srcset` | ✔ | Hapus berkas dari object storage |
| Halaman statis dan artikel blog: draf, terbit, arsip | ✔ | Review, jadwal terbit, kalender (FR-134, R2) |
| | | Peringatan deskripsi produk ganda (15.3, DEF-R1A-162) |
| Halaman kebijakan (privasi, retur, pengiriman) | ✔ | |
| Judul dan deskripsi beranda, blokir crawler AI per storefront | ✔ | `llms.txt`, editor redirect (R2) |

## 1. Data (migration `0039` media, `0040` konten)

Semua tabel ber-`tenant_id` dan `company_id`, RLS `FORCE`, FK komposit.

| Tabel | Isi |
|---|---|
| `media_assets` | Satu unggahan: tujuan `PRODUCT` atau `CONTENT`, `object_key` asli (bucket privat), tipe, ukuran byte, lebar, tinggi, `sha256`, status `PENDING`, `READY`, atau `FAILED`, alasan gagal, jumlah percobaan, `claimed_until` |
| `media_renditions` | Per asset: format (`webp`, `avif`), lebar, tinggi, byte, `object_key` publik. Unik per asset, format, dan lebar |
| `content_items` | Per storefront: jenis `PAGE` atau `ARTICLE`, slug terbit dan peran terbit (salinan dari revisi terbit; unik per storefront), status `DRAFT`, `PUBLISHED`, `ARCHIVED`, revisi draf, revisi terbit, waktu terbit pertama |
| `content_revisions` | Slug, peran halaman, judul, ringkasan, isi, label kategori, nama penulis, judul dan deskripsi SEO, asset sampul. Tidak diubah setelah dibuat |
| `storefront_seo_settings` | Satu baris per storefront: judul dan deskripsi beranda, `block_ai_crawlers` (default `false`) |
| `product_media` | Kolom baru `media_asset_id` (FK komposit). `object_key` menjadi boleh NULL; CHECK: tepat satu dari keduanya terisi |
| `redirects` | CHECK path diperluas ke `/blog/{slug}` dan `/halaman/{slug}` |

`PUBLISHED` selalu menunjuk satu revisi terbit (CHECK). Mengubah konten terbit membuat revisi draf baru; storefront tetap menampilkan revisi terbit sampai diterbitkan lagi [K]. Slug dan peran halaman ikut revisi, sehingga `cms.manage` saja tidak dapat mengubah alamat publik atau mengganti halaman kebijakan; keduanya baru berlaku saat `cms.publish` [K]. Bentrok slug atau peran ditolak saat terbit.

## 2. Unggah gambar

### 2.1 Route

`POST /uploads/media` di api: byte diterima server, bukan signed PUT (DEC-R1A-27, mengganti jalur `/uploads/sign` untuk media katalog di DEF-R1A-71). Konvensinya sama dengan `/uploads/refund-proof` (kontrak `12` §3): session staf, Origin wajib sama dengan host, body mentah.

| Bagian | Isi |
|---|---|
| Header | `X-Company-Id`, `X-Media-Purpose` (`PRODUCT` atau `CONTENT`), `Idempotency-Key` |
| Izin | `PRODUCT`: `catalog.media.manage`; `CONTENT`: `cms.manage` |
| Jawaban | `{ mediaAssetId, status }`; berkas identik (`sha256`) dengan tujuan sama di company itu mengembalikan asset yang sudah ada |
| Batas laju | Bucket sendiri `admin.upload.media.user`, 200 per 10 menit |
| Error | `VALIDATION_FAILED` (tipe, ukuran, piksel, animasi), `FORBIDDEN`, `RATE_LIMITED` |

- Hanya JPEG, PNG, dan WebP, dikenali dari magic bytes [K]. SVG, GIF, WebP beranimasi, dan APNG ditolak [K].
- Maksimal 5 MiB dan 24 megapiksel, sisi paling panjang 16.383 piksel (batas WebP). Api membaca dimensi dari header berkas dengan pemeriksa sendiri (api tidak memakai `sharp`) dan menolak sebelum ada proses dekode [K].

### 2.2 Penyimpanan

- Asli disimpan di bucket **privat** dan tidak pernah dilayani ke publik [K]: asli dapat memuat lokasi GPS dan metadata lain.
- Port `ObjectStore` ditambah `get(key, maxBytes)` untuk worker.
- Port terpisah `PublicMediaStore` untuk bucket publik: ACL `public-read`, `Cache-Control: public, max-age=31536000, immutable`. Hanya worker yang menulis ke sana [K].

### 2.3 Pengolahan

- Worker mengambil satu asset dengan klaim berjangka (`claimed_until`) dan menaikkan jumlah percobaan **saat klaim**, sehingga proses yang mati kehabisan memori tetap terhitung [K]. Sesudah tiga klaim → `FAILED`; layar menawarkan unggah ulang.
- `sharp` berjalan dengan `concurrency(1)` dan `cache(false)`. Batas memori worker dinaikkan dari 256 MB ke 384 MB dan diukur di staging dengan gambar 24 megapiksel.
- Rendition WebP dan AVIF pada lebar 320, 640, 960, 1280, 1920 yang tidak melebihi lebar asli (gambar lebih kecil dari 320 mendapat satu rendition selebar aslinya). Gambar di-encode ulang, orientasi EXIF diterapkan, metadata dibuang [K].
- Kunci publik `media/{assetId}/{lebar}.{format}`, tanpa ID tenant.

### 2.4 Kaitan dan pencabutan

- `catalog.media.attach` hanya menerima `mediaAssetId`, dicari di tenant dan company pemanggil, bertujuan `PRODUCT`, status `PENDING` atau `READY` [K]. Kunci object dari klien tidak pernah diterima [K]. Baris baru mengisi `media_asset_id`, bukan `object_key`.
- Gambar yang belum `READY` tidak tampil di storefront. Baris lama ber-`object_key` tetap tampil seperti sekarang.
- Melepas gambar dari produk hanya menghapus kaitannya. Berkas tidak dihapus otomatis di R1a (§10 #6).
- Gambar yang salah unggah (misalnya memuat data pribadi) dicabut operator platform lewat runbook: hapus object di bucket publik, purge CDN, tandai asset `FAILED` dengan alasan `TAKEDOWN`. Runbook dan skripnya dibuat di PR 1. Pencabutan berlaku juga untuk asset lain di company itu yang berkasnya identik, dan unggahan ulang berkas itu ditolak. Asli di bucket privat disimpan.

## 3. Konten

- Isi ditulis dengan **Markdown terbatas**: judul tingkat 2–3, paragraf, tebal, miring, daftar, kutipan, tautan, dan gambar media sendiri dengan sintaks `![alt](media:{assetId})`: asset bertujuan `CONTENT` milik company yang sama dan `READY`; alt wajib; gambar beralamat luar dibuang [K]. HTML mentah ditampilkan sebagai teks [K].
- Tautan hanya `https:`, `mailto:`, `tel:`, atau path yang diawali satu `/` yang tidak diikuti `/` atau `\`; karakter kontrol dan skema lain ditolak [K]. Tautan luar memakai `rel="noopener noreferrer"`.
- Server storefront yang merender Markdown; isi tidak pernah dipasang sebagai HTML tanpa di-escape.
- Slug mengikuti 15.1. Perubahan slug konten yang pernah terbit membuat redirect 301 (`AUTO_SLUG`). Arsip → 410. Terbit lagi menghapus redirect path itu.
- Peran halaman `PRIVACY`, `RETURN`, `SHIPPING`: paling banyak satu halaman per peran per storefront. Bila terbit, ditautkan di footer. Halaman produk menautkan kebijakan retur dan menampilkan metode kirim beserta tarifnya di HTML awal (15.4, DEF-R1A-56). URL kebijakan privasi di pengaturan analytics tetap milik tenant dan tetap wajib `https` (`17` §2.1): menerbitkan halaman `PRIVACY` tidak mengubahnya dan tidak menaikkan `policy_version`. Layar analytics menawarkan mengisinya dengan alamat halaman itu di domain utama.

## 4. Storefront dan SEO

| Rute | Isi |
|---|---|
| `/blog` | Daftar artikel terbit, terbaru dulu, berhalaman |
| `/blog/{slug}` | Artikel: penulis, tanggal, kategori, JSON-LD `Article` dan `BreadcrumbList` |
| `/halaman/{slug}` | Halaman statis |

- Hanya konten `PUBLISHED` milik storefront host itu yang dilayani; lainnya 404, atau 301/410 dari `redirects` [K].
- Judul dan deskripsi: isian editor, jika kosong template 15.1.
- `og:image` dan gambar JSON-LD memakai rendition WebP terlebar.
- Sitemap memuat konten terbit. `robots.txt` memblokir daftar user-agent crawler AI bila `block_ai_crawlers`; daftar dicek ke dokumentasi resmi saat dibuat (15.4).
- Gambar memakai `<picture>` dengan `srcset` AVIF dan WebP, `width` dan `height` nyata, `sizes` sesuai tata letak, lazy-load kecuali kandidat LCP yang di-preload.
- `catalog.media.attach`, `.reorder`, `.update`, dan `.remove` memancarkan `product.updated`.
- Event `content.published`, `content.archived`, `storefront.seo_updated`, `media.ready`, dan `shipping_method.changed` masuk `HTML_CACHE_EVENTS`.

## 5. API dan layar

| Procedure | Izin |
|---|---|
| `cms.content.list` / `.get` | `cms.read` |
| `cms.content.save` (buat atau revisi draf) | `cms.manage` |
| `cms.content.publish` / `.archive` | `cms.publish` |
| `cms.seo.get` / `.save` | `storefront.read` / `storefront.manage` |
| `catalog.media.list` / `.attach` / `.reorder` / `.update` / `.remove` | `catalog.read` (list) / `catalog.media.manage` |
| `cms.media.list` (pemilih gambar konten) | `cms.read` |

Router admin tidak memakai awalan `storefront.` (DEF-R1A-159). Tidak ada permission baru. Alt text wajib; default `{nama produk} {varian}`.

Layar: SCR-031 "CMS" (daftar, editor dengan pratinjau, terbitkan, arsipkan, pengaturan SEO); bagian gambar di SCR-016 (unggah, urutkan, alt, status pengolahan). Keduanya dapat dipakai di ponsel.

## 6. Audit, ekspor, dan konfigurasi

- Audit: `cms.content.save`, `.publish`, `.archive`, `cms.seo.save`, `catalog.media.upload`, `.attach`, `.reorder`, `.update`, `.remove`. Tanpa isi artikel di metadata.
- Ekspor data company (kontrak `16`): dataset baru `content` (izin `cms.read`) berisi `content_items`, revisi terbit, dan `storefront_seo_settings` (§10 #7). `media_assets`, `media_renditions`, `product_media.media_asset_id`, dan berkas gambar tidak disertakan. Setiap tabel dan kolom baru diberi keputusan di `export/registry.ts`, dan tabel `16` §4 diperbarui di PR kode yang menambahkannya.

| Env | Isi | Bila kosong |
|---|---|---|
| `OBJECT_STORAGE_BUCKET_PUBLIC` (baru, hanya worker) | Bucket media publik di depan `CDN_BASE_URL` | Worker tetap berjalan (aturan `16` §5.2), mencatat `worker.media_storage_missing`; asset tetap `PENDING` tanpa menghabiskan percobaan |
| `CDN_BASE_URL` | Sudah ada; sekarang juga dibaca api untuk pratinjau gambar di admin | Layar admin hanya menampilkan status, tanpa pratinjau |

Worker dan api harus memakai object storage bersama. Compose tidak memuat layanan object storage lokal (image MinIO tidak dapat ditarik saat PR 1); developer memakai bucket development sendiri, dan tanpa itu gambar tetap `PENDING`. Kunci akses dibatasi ke bucket privat dan publik (mengubah `deployment.md` 13.1, di PR 1).

## 7. Acceptance

| ID | Uji |
|---|---|
| AT-MED-01 [K] | Tipe dari magic bytes; SVG, berkas palsu, terlalu besar, dan terlalu banyak piksel ditolak; izin dan isolasi tenant |
| AT-MED-02 [K] | Rendition WebP dan AVIF, tanpa pembesaran, tanpa EXIF; asli tidak dapat diambil publik; gagal → `FAILED`; idempotent dengan dua worker |
| AT-MED-03 | Storefront: `srcset`, `width`/`height` nyata, alt; asset belum `READY` tidak tampil |
| AT-CMS-01 [K] | Draf tidak pernah publik; ubah konten terbit tidak tampil sebelum diterbitkan; isolasi storefront dan tenant; izin per aksi |
| AT-CMS-02 [K] | HTML mentah dan tautan `javascript:` tidak dapat dieksekusi |
| AT-CMS-03 | Slug berubah → 301 satu langkah; arsip → 410; peran halaman tunggal |
| AT-SEO-02 | `Article` valid, sitemap, robots blokir AI, informasi ongkir dan retur di HTML awal, cache dibersihkan |
| AT-SEO-01 | Diulang: Lighthouse mobile dengan foto asli, LCP < 2,5 detik (DEF-R1A-148) |

## 8. Urutan PR

1. Migration `0039`, unggah gambar, pengolahan di worker, gambar produk di SCR-016.
2. `srcset` di storefront; Lighthouse diulang.
3. Migration `0040`, konten: domain, API, SCR-031.
4. Storefront `/blog` dan `/halaman`, kebijakan, SEO, sitemap, robots.

Gambar didahulukan karena LCP adalah syarat go-live.

## 9. Pekerjaan pemilik sebelum go-live

Bucket publik dan CDN di Spaces, env `OBJECT_STORAGE_BUCKET_PUBLIC` di worker, kunci akses yang dibatasi ke dua bucket, serta memastikan memori droplet cukup saat pengolahan AVIF (diukur di staging).

## 10. Usulan (disetujui 2027-01-02, DEC-R1A-168–176)

| # | Pertanyaan | Usulan |
|---|---|---|
| 1 | Format isi artikel | Markdown terbatas tanpa HTML; editor teks biasa dengan pratinjau |
| 2 | Pengolah gambar | `sharp` di worker, satu gambar pada satu waktu (ADR-0051) |
| 3 | Batas unggahan dan memori | JPEG/PNG/WebP, 5 MiB, 24 megapiksel, 200 unggahan per 10 menit; worker 384 MB |
| 4 | Kategori blog | Satu label teks per artikel, tanpa halaman arsip kategori di R1a |
| 5 | Penulis | Nama tampilan yang diketik editor, bukan nama akun staf |
| 6 | Hapus berkas gambar | Tidak di R1a; hanya lepas kaitan |
| 7 | Ekspor data | Tambah dataset `content`, tanpa berkas gambar |
| 8 | Halaman kebijakan | Tiga peran (`PRIVACY`, `RETURN`, `SHIPPING`), tidak wajib untuk go-live, tetapi diingatkan di layar |
| 9 | Peringatan deskripsi produk ganda (15.3) | Ditunda ke sesudah R1a (DEF-R1A-162) |
