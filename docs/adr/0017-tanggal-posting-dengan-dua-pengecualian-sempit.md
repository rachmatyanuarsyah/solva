# ADR-017: Tanggal posting dengan dua pengecualian sempit
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-017

## Status
Diterima, menggantikan ADR-014

## Konteks
DA-002 dan DA-007.

## Keputusan
backdating dilarang kecuali saldo awal (tanggal cut-over) dan posting cut-off ke periode `CLOSING`; WAC menurut urutan posting.

## Alternatif yang ditolak
backdating bebas dengan rekalkulasi WAC (kompleks dan rawan), larangan mutlak (opname akhir tahun jatuh di tahun berikutnya).

## Konsekuensi
—

## Rujukan
FR-107, FR-123.
