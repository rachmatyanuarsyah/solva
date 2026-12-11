# ADR-002: Book of record internal
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-002

## Status
Diterima

## Konteks
platform harus berjalan tanpa software akuntansi eksternal.

## Keputusan
Accounting Basic adalah book of record untuk transaksi asal platform; provider eksternal hanya tujuan sinkronisasi.

## Alternatif yang ditolak
Accurate/Mekari sebagai ledger utama (ketergantungan provider, tidak ada jurnal saat provider mati).

## Konsekuensi
koreksi selalu di platform.

## Rujukan
FR-111, FR-118.
