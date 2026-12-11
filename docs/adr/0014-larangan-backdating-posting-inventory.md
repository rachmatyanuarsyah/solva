# ADR-014: Larangan backdating posting inventory
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-014

## Status
Digantikan oleh ADR-017.

## Konteks
Larangan posting inventory backdated diusulkan agar perhitungan WAC dan period close deterministik.

## Keputusan
Posting inventory tidak boleh backdated di v1: `posted_at` = waktu server dan periode = periode `posted_at`.

## Alternatif yang ditolak
—

## Konsekuensi
Stock opname akhir tahun dan cut-off jatuh di periode berikutnya (temuan DA-007). Karena itu keputusan ini digantikan oleh [ADR-017](0017-tanggal-posting-dengan-dua-pengecualian-sempit.md); isi ADR ini tidak diubah.
