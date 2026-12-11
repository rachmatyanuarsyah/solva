# ADR-020: Topologi deployment
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-020

## Status
Diterima

## Konteks
DA-016; droplet 1 GB yang ada tidak cukup untuk production.

## Keputusan
development memakai droplet 1 GB yang ada (all-in-one, tanpa uang nyata); production memakai droplet 2 GB untuk app/worker/Redis + Managed PostgreSQL + object storage, region Singapura.

## Alternatif yang ditolak
satu droplet 4 GB all-in-one (tim menjadi DBA, backup bergantung pada disk yang sama), Kubernetes (berlebihan).

## Konsekuensi
availability jujur 99,5%.

## Rujukan
NFR-006–NFR-009.
