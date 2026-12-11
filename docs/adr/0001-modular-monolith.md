# ADR-001: Modular monolith
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-001

## Status
Diterima

## Konteks
konsistensi transaksi order–stok–ledger, tim kecil/agen AI.

## Keputusan
satu deployable backend dengan batas modul tegas + worker.

## Alternatif yang ditolak
microservices (biaya operasional dan konsistensi terdistribusi).

## Konsekuensi
deploy sederhana; ekstraksi service mungkin nanti lewat event yang sudah ada.

## Rujukan
FR-001, NFR-010.
