# ADR-010: Pessimistic locking untuk posting
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-010

## Status
Diterima

## Konteks
Konteks tidak dicatat terpisah di Blueprint Solva v.1; alasannya tersirat di Keputusan dan Alternatif yang ditolak.

## Keputusan
`SELECT … FOR UPDATE` dengan urutan kunci `(warehouse_id, sku_id)`.

## Alternatif yang ditolak
optimistic versioning (retry storm saat flash sale, sulit menjaga WAC deterministik).

## Konsekuensi
—

## Rujukan
FR-089, FR-090, NFR-010.
