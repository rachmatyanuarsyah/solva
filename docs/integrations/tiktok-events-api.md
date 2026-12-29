# Integrasi: TikTok Events API
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: integrasi TikTok Events API

| Aspek | Isi |
|---|---|
| Rilis | R1a |
| Tujuan dan arah data | Keluar: event server-side dengan `event_id` |
| Autentikasi | Access token per pixel |
| Penanganan kegagalan dan retry | Sama |
| Cara pengujian | Test events; langkahnya di [qa-analytics.md](qa-analytics.md) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.
