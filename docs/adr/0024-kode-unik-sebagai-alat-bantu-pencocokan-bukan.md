# ADR-024: Kode unik sebagai alat bantu pencocokan, bukan tagihan
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-024

## Status
Diterima

## Konteks
DA-004 dan keputusan pemilik produk.

## Keputusan
mode `NONE` memakai bukti transfer sebagai satu-satunya sumber; mode `ADD_1_999` memakai mutasi; kode dicatat di clearing dan dikembalikan saat batal.

## Alternatif yang ditolak
kode sebagai bagian tagihan (order macet saat customer lupa kode).

## Konsekuensi
—

## Rujukan
FR-066, FR-067.
