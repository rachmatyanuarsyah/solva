# ADR-015: Storefront SSR dengan framework mapan dan cache HTML
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-015

## Status
Diterima

## Konteks
DA-010; SSR Vite buatan sendiri terlalu berat untuk tim agen.

## Keputusan
`apps/storefront` dengan React Router v7 framework mode, cache HTML per host+path di Redis, data volatil di klien, Caddy on-demand TLS.

## Alternatif yang ditolak
SSR Vite kustom (banyak kode infrastruktur), SSG (rebuild per perubahan tenant), Next.js (mengganti stack lebih luas dari yang perlu).

## Konsekuensi
dua aplikasi frontend; event invalidasi cache wajib.

## Rujukan
FR-023, NFR-004, NFR-005.
