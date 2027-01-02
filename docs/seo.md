# SEO
> Bagian dari [Blueprint Solva v.1](blueprint.md) · Versi v.1 · Sumber kebenaran untuk: SEO halaman publik storefront: URL, metadata, structured data, performa, konten, AI search, checklist QA

## 15. SEO

Hanya untuk halaman publik storefront. Admin, akun customer, checkout, dan staging mengirim `noindex`.

### 15.1 Teknis

- **Rendering:** SSR untuk semua halaman publik (7.8); isi utama dan metadata ada di HTML awal.
- **Struktur URL:**

| Halaman | Pola | Catatan |
|---|---|---|
| Beranda | `/` | — |
| Kategori | `/kategori/{slug}` | Slug unik per storefront |
| Produk | `/produk/{slug}` | Varian memakai parameter `?varian=`, canonical ke produk |
| Konten | `/blog/{slug}`, `/halaman/{slug}` | — |
| Pencarian | `/cari?q=` | `noindex, follow` |

- **Slug:** huruf kecil, angka, tanda hubung; dibuat dari nama; dapat diubah. Perubahan slug **otomatis** membuat redirect 301 dari path lama (`redirects.source = AUTO_SLUG`) di R1a; rantai redirect diratakan menjadi satu langkah.
- **Metadata per jenis halaman:** title, meta description, Open Graph, Twitter card. Template default: produk `{nama} – {harga} | {nama toko}`; kategori `{nama kategori} | {nama toko}`; artikel `{judul} | {nama toko}`. Editor dapat menimpa.
- **Structured data (JSON-LD):** `Product` + `Offer` (harga, `priceCurrency` IDR, `availability`), `BreadcrumbList`, `Organization`, `WebSite` (dengan `SearchAction`), `Article` untuk blog. `Review`/`AggregateRating` hanya dari verified review [R2].
- **Canonical:** varian, filter, sort, dan paginasi canonical ke URL dasar; parameter `utm_*`, `gclid`, `fbclid`, `ttclid`, `sort`, `filter` tidak di-index.
- **sitemap.xml** per storefront, otomatis, dipecah per 10.000 URL, hanya URL 200 yang boleh di-index. **robots.txt** per storefront dari template.
- **Produk habis stok:** tetap HTTP 200 dengan `availability: OutOfStock` dan tombol "beri tahu saya" dinonaktifkan di v1.
- **Produk tidak dapat dijual (tanpa harga) atau diarsipkan:** 301 ke kategori utamanya bila ada; jika tidak, 410.
- **Produk dihapus:** 301 ke kategori utama (`redirects.source = AUTO_DELETE`), atau 410 bila kategori tidak ada.
- Google Search Console diverifikasi per domain storefront oleh tenant; panduan ada di admin.

### 15.2 Performa

- Target CWV di NFR-005.
- Gambar: konversi WebP/AVIF dan `srcset` (13.6); `width`/`height` eksplisit; lazy-load di bawah layar; gambar utama produk (kandidat LCP) di-preload dan tidak di-lazy-load.
- Kompresi, HTTP/2–3, dan `Cache-Control`: 13.6.
- Font di-preload dengan `font-display: swap`; skrip pihak ketiga (tag manager, pixel, chat) dimuat setelah interaksi pertama atau setelah consent.

### 15.3 Konten

- Bahasa Indonesia saja (A-04); tanpa hreflang di v1.
- Alt text wajib di form media; default otomatis `{nama produk} {varian/warna}`.
- Blog `/blog/{slug}` dengan kategori, penulis, schema `Article`, dan tautan internal ke produk/kategori.
- Halaman kategori mendukung teks pengantar unik; form produk menampilkan peringatan bila deskripsi identik dengan produk lain di storefront yang sama.

### 15.4 Visibilitas di AI search

- Nama, harga, ketersediaan, informasi ongkir, dan kebijakan retur ada di HTML awal.
- Kebijakan crawler AI: **default mengizinkan** crawler pencarian dan AI di robots.txt; tenant dapat memblokir per storefront lewat pengaturan robots. Nama user-agent crawler AI dicek ke dokumentasi resmi setiap kali template robots diperbarui. Daftar yang diblokir bila tenant memilihnya ada di `apps/storefront/app/routes/robots.ts` (dicek 2027-01-02). Pengambilan atas permintaan pengguna (`ChatGPT-User`, `Perplexity-User`, `meta-externalfetcher`) dapat mengabaikan robots.txt menurut operatornya.
- Proteksi bot di Caddy/CDN tidak boleh memblokir crawler yang diizinkan.
- `llms.txt` opsional per storefront [R2].

### Contoh implementasi (untuk disalin developer)

**Title dan meta description per jenis halaman** (template 15.1; contoh toko "Kopi Nusantara"):

| Halaman | `<title>` | Meta description |
|---|---|---|
| Beranda | `Kopi Nusantara – Kopi Lokal Sangrai Segar` | `Belanja kopi biji dan bubuk dari petani lokal, disangrai setiap minggu. Kirim ke seluruh Indonesia.` |
| Kategori | `Kopi Robusta \| Kopi Nusantara` | Teks pengantar kategori, dipotong ±155 karakter |
| Produk | `Kopi 250 g Robusta – Rp116.700 \| Kopi Nusantara` | `Kopi robusta 250 g, sangrai medium, rasa cokelat dan karamel. Stok tersedia, dikirim 1×24 jam.` |
| Artikel | `Cara Menyeduh Kopi Tubruk \| Kopi Nusantara` | Ringkasan artikel ±155 karakter |
| Pencarian | `Hasil pencarian "robusta" \| Kopi Nusantara` | — (`noindex, follow`) |

**JSON-LD halaman produk** (dirender server di `<head>`; nilai dari data produk, price list aktif, dan ketersediaan saat render):

```html
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Product",
      "@id": "https://kopinusantara.com/produk/kopi-250-g-robusta#product",
      "name": "Kopi 250 g Robusta",
      "sku": "KOPI-250-ROB",
      "gtin13": "8991234567890",
      "brand": { "@type": "Brand", "name": "Kopi Nusantara" },
      "description": "Kopi robusta 250 g, sangrai medium, rasa cokelat dan karamel.",
      "image": [
        "https://cdn.kopinusantara.com/media/kopi-250-rob-1280.webp",
        "https://cdn.kopinusantara.com/media/kopi-250-rob-960.webp"
      ],
      "offers": {
        "@type": "Offer",
        "url": "https://kopinusantara.com/produk/kopi-250-g-robusta",
        "priceCurrency": "IDR",
        "price": "116700",
        "availability": "https://schema.org/InStock",
        "itemCondition": "https://schema.org/NewCondition",
        "seller": { "@type": "Organization", "name": "Kopi Nusantara" }
      }
    },
    {
      "@type": "BreadcrumbList",
      "itemListElement": [
        { "@type": "ListItem", "position": 1, "name": "Beranda", "item": "https://kopinusantara.com/" },
        { "@type": "ListItem", "position": 2, "name": "Kopi Robusta", "item": "https://kopinusantara.com/kategori/kopi-robusta" },
        { "@type": "ListItem", "position": 3, "name": "Kopi 250 g Robusta" }
      ]
    }
  ]
}
</script>
```

Aturan: `price` = harga list yang ditampilkan (termasuk PPN bila company PKP dan harga termasuk pajak), tanpa ongkir; `availability` = `OutOfStock` bila stok tersedia 0 (15.1); `gtin13` hanya bila barcode diisi; `aggregateRating`/`review` hanya dari verified review [R2]. `Organization` dan `WebSite` (dengan `SearchAction` ke `/cari?q={search_term_string}`) dirender di beranda. Nama toko dan domain di atas hanya contoh.

### 15.5 Checklist QA SEO

Butir yang dapat diperiksa mesin dijalankan di CI dan dengan `pnpm seo:qa <origin>` (kontrak R1a `17` §7.1): isi HTML tanpa JavaScript, metadata, canonical, JSON-LD, stok 0, redirect, alt dan ukuran gambar, `sitemap.xml`, `robots.txt`, dan `noindex` storefront. Dikerjakan manusia: Rich Results Test, validator sitemap, Search Console, Lighthouse, dan `noindex` admin. Artikel, halaman toko, dan format WebP/AVIF diuji di `apps/storefront/tests/content.test.mjs`.

**Produk**
- [ ] `curl` URL produk tanpa JavaScript menampilkan nama, harga, dan ketersediaan.
- [ ] `<title>`, meta description, canonical, dan JSON-LD ada di view-source; JSON-LD lolos Rich Results Test.
- [ ] Produk stok 0 mengembalikan 200 dengan `OutOfStock`.
- [ ] Mengubah slug menghasilkan 301 dari URL lama ke URL baru dalam satu langkah.
- [ ] Produk dihapus mengembalikan 301 ke kategori atau 410.

**Kategori dan artikel**
- [ ] Parameter filter/sort memiliki canonical ke URL dasar.
- [ ] Artikel memiliki schema `Article` yang valid.

**Global**
- [ ] Lighthouse mobile memenuhi NFR-005 untuk beranda, kategori, dan produk.
- [ ] Semua gambar punya alt, ukuran eksplisit, dan format WebP/AVIF.
- [ ] `sitemap.xml` hanya berisi URL 200 yang boleh di-index (validator sitemap).
- [ ] Admin, akun, checkout, dan staging mengirim `noindex`.
- [ ] `robots.txt` tidak memblokir halaman publik; request dengan user-agent crawler yang diizinkan mendapat 200.
