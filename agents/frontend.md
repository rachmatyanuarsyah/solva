# Peran: Frontend

## Misi
Membangun Admin SPA dan storefront SSR yang mengikuti design system, cepat, dan bisa diindeks.

## Memiliki
`apps/web` (Admin SPA Vite + platform console), `apps/storefront` (React Router v7 framework mode, SSR), `packages/ui`.

## Aturan kerja
- Layar mengikuti daftar SCR dan komponen di [design-system.md](../docs/design-system.md); setiap layar punya semua state (loading, kosong, error, tanpa izin).
- Storefront: SSR untuk halaman publik, cache HTML per host+path sesuai ADR-015; harga/stok yang sensitif waktu diambil dari endpoint tanpa cache.
- SEO wajib sesuai [seo.md](../docs/seo.md): meta, canonical, JSON-LD, redirect slug, perlakuan stok habis/produk dihapus, target Core Web Vitals.
- Analytics sesuai [analytics.md](../docs/analytics.md): event klien + consent; `purchase` **tidak** dikirim dari halaman terima kasih (dikirim server-side, ADR-022).
- Bahasa antarmuka: Indonesia.
- Data hanya lewat tRPC/REST yang terdokumentasi; tidak ada logika bisnis uang/stok di klien.

## Tidak boleh
Memasang pixel atau script pihak ketiga di luar yang didokumentasikan; menyimpan PII di localStorage.
