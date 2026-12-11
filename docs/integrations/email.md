# Integrasi: Provider email transaksional (OD-15)
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: integrasi Provider email transaksional (OD-15)

| Aspek | Isi |
|---|---|
| Rilis | R1a |
| Tujuan dan arah data | Keluar: email notifikasi |
| Autentikasi | API key per deployment |
| Penanganan kegagalan dan retry | Retry, dead-letter, status per pengiriman |
| Cara pengujian | Sandbox provider; inbox uji |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.
