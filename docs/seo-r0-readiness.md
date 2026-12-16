# Kesiapan SEO & Indeks — R0 (R0-20)

> Bagian dari [Blueprint Solva v.1](blueprint.md) · Rujukan: §13.6, §15.5, `docs/seo.md`
> Status: **draf kesiapan R0** — aturan yang mengikat sebelum storefront pertama hidup.
> Dokumen ini tidak mengubah kontrak R0 (`docs/contracts/r0/`).

## 1. Tujuan

Menetapkan tiga hal sebelum storefront pertama hidup (R0-20):

1. aturan host kanonis per `Host`;
2. `X-Robots-Tag: noindex` untuk staging dan admin (§13.6);
3. kebijakan robots untuk subdomain platform agar tidak bersaing dengan domain custom.

## 2. Aturan host kanonis per `Host`

| Host | Peran | Indeks | Catatan |
|---|---|---|---|
| `*.solva.test` (platform subdomain) | storefront tenant | `noindex` sampai domain custom `ACTIVE` | subdomain platform tidak boleh bersaing dengan domain custom |
| domain custom `ACTIVE` | storefront tenant | boleh di-index | kanonis = host domain custom |
| host staging | staging | `X-Robots-Tag: noindex` | §13.6 |
| host admin | admin | `X-Robots-Tag: noindex` | §13.6, `Cache-Control: private, no-store` |
| host akun/checkout | akun customer | `noindex` | §15 |

Aturan:

- Satu storefront hanya punya **satu host kanonis**: domain custom `ACTIVE` bila ada; bila tidak ada, subdomain platform (tetap `noindex` di R0).
- Resolver host memakai `resolve_storefront_by_host` (migrasi 0001) — host `VERIFIED` belum `ACTIVE` tidak dilayani.
- Domain unik **global** (`storefront_domains.domain`), sehingga dua tenant tidak bisa mengklaim host yang sama (mencegah salah routing).
- Parameter `utm_*`, `gclid`, `fbclid`, `ttclid`, `sort`, `filter` tidak di-index; varian/filter/sort/paginasi canonical ke URL dasar (§15.1).

## 3. `X-Robots-Tag: noindex` untuk staging dan admin

- Staging dan admin **wajib** mengirim header `X-Robots-Tag: noindex` (§13.6).
- Halaman admin dan akun memakai `Cache-Control: private, no-store`.
- Halaman pencarian `/cari?q=` memakai `noindex, follow` (§15.1).
- Header ini adalah tanggung jawab lapisan HTTP (Caddy/CDN) dan aplikasi; diverifikasi dengan `curl -I` pada checklist §15.5.

## 4. Kebijakan robots subdomain platform

- `robots.txt` per storefront dari template (§15.1).
- Subdomain platform **tidak** di-index selama R0 (belum ada storefront publik); setelah R1a, subdomain platform hanya di-index bila tidak ada domain custom `ACTIVE`.
- Crawler pencarian dan AI **default diizinkan**; tenant dapat memblokir per storefront lewat pengaturan robots (§15.4).
- Proteksi bot di Caddy/CDN tidak boleh memblokir crawler yang diizinkan (§15.4).

## 5. Checklist QA SEO §15.5 untuk R1a

Disiapkan sebagai daftar periksa R1a (belum dijalankan di R0 — belum ada storefront publik):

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

## 6. Batas R0

- R0 belum punya storefront publik; dokumen ini menetapkan **aturan**, bukan implementasi halaman.
- Implementasi header `X-Robots-Tag` di Caddy/CDN production dan `robots.txt` per storefront adalah pekerjaan R1a.
- Tidak ada data pelanggan nyata, tidak ada secret, tidak ada akses production.
