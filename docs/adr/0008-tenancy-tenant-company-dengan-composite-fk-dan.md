# ADR-008: Tenancy `tenant → company` dengan composite FK dan RLS
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-008

## Status
Diterima

## Konteks
Konteks tidak dicatat terpisah di Blueprint Solva v.1; alasannya tersirat di Keputusan dan Alternatif yang ditolak.

## Keputusan
Tenancy `tenant → company` dengan composite FK dan RLS.

## Alternatif yang ditolak
schema-per-tenant dan database-per-tenant sejak awal (migrasi ribuan schema, biaya).

## Konsekuensi
lint schema wajib (9.8).

## Rujukan
FR-001, NFR-011.
