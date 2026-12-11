# Integrasi: GA4 Measurement Protocol
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: integrasi GA4 Measurement Protocol

| Aspek | Isi |
|---|---|
| Rilis | R1a |
| Tujuan dan arah data | Keluar: `purchase` dan event server-side |
| Autentikasi | API secret per properti |
| Penanganan kegagalan dan retry | Retry 24 jam, lalu dead-letter |
| Cara pengujian | DebugView, properti staging |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.
