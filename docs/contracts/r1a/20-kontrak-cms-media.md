# Kontrak R1a — 20 CMS, media, dan SEO storefront (S2d)

> Bagian dari kontrak slice R1a. Sumber perilaku: [3.1.18](../../requirements/18-cms-seo-customer-care.md), [seo 15](../../seo.md), [deployment 13.6](../../deployment.md), [security 12](../../security.md), [data-model 9](../../data-model.md), kontrak [`08`](08-erd-storefront.md) dan [`17`](17-kontrak-analytics.md). FR: FR-023 (sisa), FR-129, FR-130 (sisa), FR-133. Layar: SCR-016 (gambar produk), SCR-035 (konten, baru).
>
> Status: **draf, menunggu persetujuan pemilik produk** (usulan §10), termasuk [ADR-0051](../../adr/0051-pengolahan-gambar-dengan-sharp-di-worker.md).

## 0. Lingkup

| Bagian | S2d | Di luar S2d |
|---|---|---|
| Unggah gambar produk, rendition WebP/AVIF, `srcset` | ✔ | Hapus berkas dari object storage |
| Halaman statis dan artikel blog: draf, terbit, arsip | ✔ | Review, jadwal terbit, kalender (FR-134, R2) |
| Halaman kebijakan (privasi, retur, pengiriman) | ✔ | |
| Judul dan deskripsi beranda, blokir crawler AI per storefront | ✔ | `llms.txt`, editor redirect (R2) |

## 1. Data (migration `0039`)

Semua tabel ber-`tenant_id` dan `company_id`, RLS `FORCE`, FK komposit.

| Tabel | Isi |
|---|---|
| `media_assets` | Satu unggahan: `object_key` asli (bucket privat), tipe, ukuran byte, lebar, tinggi, `sha256`, status `PENDING`, `READY`, atau `FAILED`, alasan gagal, jumlah percobaan |
| `media_renditions` | Per asset: format (`webp`, `avif`), lebar, tinggi, byte, `object_key` publik. Unik per asset, format, dan lebar |
| `content_items` | Per storefront: jenis `PAGE` atau `ARTICLE`, slug (unik per storefront dan jenis), status `DRAFT`, `PUBLISHED`, `ARCHIVED`, peran halaman, revisi draf, revisi terbit, waktu terbit pertama |
| `content_revisions` | Judul, ringkasan, isi, label kategori, nama penulis, judul dan deskripsi SEO, asset sampul. Tidak diubah setelah dibuat |
| `storefront_seo_settings` | Satu baris per storefront: judul dan deskripsi beranda, `block_ai_crawlers` (default `false`) |
| `product_media` | Kolom baru `media_asset_id` (boleh NULL, FK komposit) |
| `redirects` | CHECK path diperluas ke `/blog/{slug}` dan `/halaman/{slug}` |

`PUBLISHED` selalu menunjuk satu revisi terbit (CHECK). Mengubah konten terbit membuat revisi draf baru; storefront tetap menampilkan revisi terbit sampai diterbitkan lagi [K].

## 2. Unggah gambar

1. `POST /uploads/media` di api: byte diterima server, bukan signed PUT, sama dengan bukti transfer (DEC-R1A-27). Session staf, `catalog.media.manage` (gambar produk) atau `cms.manage` (gambar konten), pemeriksaan Origin, batas laju per pengguna.
2. Hanya JPEG, PNG, dan WebP, dikenali dari magic bytes [K]. SVG dan GIF ditolak. Maksimal 5 MiB dan 40 megapiksel; batas piksel diperiksa dari header sebelum gambar didekode [K].
3. Asli disimpan di bucket **privat** dan tidak pernah dilayani ke publik [K]: asli dapat memuat lokasi GPS dan metadata lain.
4. Worker membuat rendition WebP dan AVIF pada lebar 320, 640, 960, 1280, 1920 yang tidak melebihi lebar asli (gambar lebih kecil dari 320 mendapat satu rendition selebar aslinya). Gambar di-encode ulang, orientasi EXIF diterapkan, metadata dibuang [K].
5. Rendition ditulis ke bucket media publik dengan kunci `media/{assetId}/{lebar}.{format}`, tanpa ID tenant, `Cache-Control: public, max-age=31536000, immutable`.
6. Gagal tiga kali → `FAILED` dengan alasan; layar menawarkan unggah ulang.

Gambar yang belum `READY` tidak tampil di storefront. Baris `product_media` lama tanpa `media_asset_id` tetap memakai `object_key` seperti sekarang.

Melepas gambar dari produk hanya menghapus kaitannya. Berkas tidak dihapus di R1a (§10 #6).

## 3. Konten

- Isi ditulis dengan **Markdown terbatas**: judul tingkat 2–3, paragraf, tebal, miring, daftar, kutipan, tautan, dan gambar dari media sendiri. HTML mentah ditampilkan sebagai teks [K].
- Tautan hanya `https:`, `mailto:`, `tel:`, atau path relatif; skema lain dibuang [K]. Tautan luar memakai `rel="noopener noreferrer"`.
- Server storefront yang merender Markdown; isi tidak pernah dipasang sebagai HTML tanpa di-escape.
- Slug mengikuti 15.1. Perubahan slug konten yang pernah terbit membuat redirect 301 (`AUTO_SLUG`). Arsip → 410. Terbit lagi menghapus redirect path itu.
- Peran halaman `PRIVACY`, `RETURN`, `SHIPPING`: paling banyak satu halaman per peran per storefront. Bila terbit, ditautkan di footer. Halaman produk menautkan kebijakan retur dan menampilkan metode kirim beserta tarifnya di HTML awal (15.4, DEF-R1A-56). Banner consent memakai halaman `PRIVACY` bila ada; jika tidak, URL yang sudah diisi tenant (`17` §2.1).

## 4. Storefront dan SEO

| Rute | Isi |
|---|---|
| `/blog` | Daftar artikel terbit, terbaru dulu, berhalaman |
| `/blog/{slug}` | Artikel: penulis, tanggal, kategori, JSON-LD `Article` dan `BreadcrumbList` |
| `/halaman/{slug}` | Halaman statis |

- Hanya konten `PUBLISHED` milik storefront host itu yang dilayani; lainnya 404, atau 301/410 dari `redirects` [K].
- Judul dan deskripsi: isian editor, jika kosong template 15.1.
- Sitemap memuat konten terbit. `robots.txt` memblokir daftar user-agent crawler AI bila `block_ai_crawlers`; daftar dicek ke dokumentasi resmi saat dibuat (15.4).
- Gambar memakai `<picture>` dengan `srcset` AVIF dan WebP, `width` dan `height` nyata, `sizes` sesuai tata letak, lazy-load kecuali kandidat LCP yang di-preload.
- Event `content.published`, `content.archived`, `storefront.seo_updated`, dan `media.ready` masuk `HTML_CACHE_EVENTS`.

## 5. API dan layar

| Procedure | Izin |
|---|---|
| `cms.content.list` / `.get` | `cms.read` |
| `cms.content.save` (buat atau revisi draf) | `cms.manage` |
| `cms.content.publish` / `.archive` | `cms.publish` |
| `cms.seo.get` / `.save` | `storefront.read` / `storefront.manage` |
| `catalog.media.list` / `.attach` / `.update` / `.detach` | `catalog.read` / `catalog.media.manage` |

Router admin tidak memakai awalan `storefront.` (DEF-R1A-159). Tidak ada permission baru. Alt text wajib; default `{nama produk} {varian}`.

Layar: SCR-035 "Halaman dan blog" (daftar, editor dengan pratinjau, terbitkan, arsipkan, pengaturan SEO); bagian gambar di SCR-016 (unggah, urutkan, alt, status pengolahan). Keduanya dapat dipakai di ponsel.

## 6. Audit, ekspor, dan konfigurasi

- Audit: `cms.content.save`, `.publish`, `.archive`, `cms.seo.save`, `catalog.media.upload`, `.attach`, `.detach`. Tanpa isi artikel di metadata.
- Ekspor data company (kontrak `16`): dataset baru `content` berisi halaman, artikel, dan revisi terbitnya (§10 #7). Berkas gambar tidak disertakan.

| Env | Isi | Bila kosong |
|---|---|---|
| `OBJECT_STORAGE_BUCKET_PUBLIC` (baru) | Bucket media publik di depan `CDN_BASE_URL` | Production gagal start; development tidak membuat rendition |
| `CDN_BASE_URL` | Sudah ada | Tidak berubah |

Worker dan api harus memakai object storage bersama (MinIO atau Spaces) untuk mengolah gambar.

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
3. Konten: domain, API, SCR-035.
4. Storefront `/blog` dan `/halaman`, kebijakan, SEO, sitemap, robots.

Gambar didahulukan karena LCP adalah syarat go-live.

## 9. Pekerjaan pemilik sebelum go-live

Bucket publik dan CDN di Spaces, kunci akses yang dibatasi ke dua bucket, serta memastikan memori droplet cukup saat pengolahan AVIF (diukur di staging).

## 10. Usulan yang menunggu keputusan

| # | Pertanyaan | Usulan |
|---|---|---|
| 1 | Format isi artikel | Markdown terbatas tanpa HTML; editor teks biasa dengan pratinjau |
| 2 | Pengolah gambar | `sharp` di worker, satu gambar pada satu waktu (ADR-0051) |
| 3 | Batas unggahan | JPEG/PNG/WebP, 5 MiB, 40 megapiksel |
| 4 | Kategori blog | Satu label teks per artikel, tanpa halaman arsip kategori di R1a |
| 5 | Penulis | Nama tampilan yang diketik editor, bukan nama akun staf |
| 6 | Hapus berkas gambar | Tidak di R1a; hanya lepas kaitan |
| 7 | Ekspor data | Tambah dataset `content`, tanpa berkas gambar |
| 8 | Halaman kebijakan | Tiga peran (`PRIVACY`, `RETURN`, `SHIPPING`), tidak wajib untuk go-live, tetapi diingatkan di layar |
| 9 | Nomor layar | SCR-035 untuk halaman dan blog |
