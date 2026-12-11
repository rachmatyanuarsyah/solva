# Solva

Platform omnichannel commerce dan operasional bisnis: storefront D2C, order, pembayaran transfer manual, fulfillment, inventory multi-gudang, purchasing, costing (Perpetual WAC), dan akuntansi dasar. Dijual sebagai SaaS dan dipakai untuk bisnis pemilik sebagai tenant pertama.

> **Status:** fase dokumentasi selesai (Blueprint Solva v.1, tag `docs-v1`). Kode belum dimulai. Pekerjaan pertama adalah **R0 — Fondasi**, lalu vertical slice **R1a — Bisa berjualan** ([docs/roadmap.md](docs/roadmap.md)).

## Mulai dari sini

| Untuk | Baca |
|---|---|
| Siapa pun yang baru | [docs/blueprint.md](docs/blueprint.md): peta dokumentasi dan urutan baca |
| Agen AI (Teamily) | [AGENTS.md](AGENTS.md), lalu file peran di [agents/](agents/README.md) |
| Kontributor manusia | [AGENTS.md](AGENTS.md) bagian alur kerja dan aturan PR |

## Stack (ringkas)

Modular monolith Node.js + TypeScript · tRPC (internal) dan REST (publik) · Drizzle + PostgreSQL ≥ 15 · Redis + BullMQ · Admin SPA Vite + React · Storefront SSR React Router v7 framework mode · Caddy (TLS on-demand) · DigitalOcean (droplet, Managed PostgreSQL, Spaces). Detail dan alasan: [docs/architecture.md](docs/architecture.md), [docs/adr/](docs/adr/README.md).

## Struktur repo

```
AGENTS.md              aturan kerja untuk agen AI dan kontributor
agents/                definisi peran tim agen
api/openapi.yaml       kontrak REST publik
docs/                  sumber kebenaran desain (lihat docs/blueprint.md)
docs/_archive/         blueprint utuh sebelum dipecah — referensi, bukan acuan
.github/               template PR/issue, CODEOWNERS (workflow CI menyusul saat scaffolding)
apps/, packages/       (belum ada) dibuat saat scaffolding R0, sesuai docs/architecture.md 7.3
```

## Lingkungan

| Lingkungan | Keterangan |
|---|---|
| Development | Droplet 1 vCPU / 1 GB yang ada, data sintetis saja |
| Staging | Sebelum go-live R1a |
| Production | Opsi A, ADR-020 — deploy hanya oleh manusia |

Detail: [docs/deployment.md](docs/deployment.md). Variabel lingkungan: [.env.example](.env.example). File `.env` asli **tidak pernah** di-commit.
