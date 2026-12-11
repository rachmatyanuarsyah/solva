# ADR-023: Pencarian PostgreSQL FTS `simple` + `unaccent` + `pg_trgm`
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-023

## Status
Diterima

## Konteks
DA-021.

## Keputusan
Pencarian PostgreSQL FTS `simple` + `unaccent` + `pg_trgm`.

## Alternatif yang ditolak
konfigurasi `english` (stemming salah), Meilisearch sejak awal (komponen tambahan).

## Konsekuensi
Meilisearch dipertimbangkan bila katalog > 50.000 SKU.

## Rujukan
FR-024.
