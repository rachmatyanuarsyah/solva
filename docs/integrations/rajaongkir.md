# Integrasi: RajaOngkir
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: integrasi RajaOngkir

| Aspek | Isi |
|---|---|
| Rilis | R3 |
| Tujuan dan arah data | Keluar: tarif, booking; masuk: tracking |
| Autentikasi | API key |
| Penanganan kegagalan dan retry | Fallback ke `FLAT_RATE` bila tarif gagal |
| Cara pengujian | Akun dan plan aktual (OD-08) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

> Status: kerangka. Dilengkapi saat integrasi ini masuk Definition of Ready.
