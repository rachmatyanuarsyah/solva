# Integrasi: Accurate Online / Mekari Jurnal
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: integrasi Accurate Online / Mekari Jurnal

| Aspek | Isi |
|---|---|
| Rilis | R3 |
| Tujuan dan arah data | Keluar: jurnal/dokumen |
| Autentikasi | OAuth 2.0 (state/PKCE bila didukung) |
| Penanganan kegagalan dan retry | Retry, dead-letter, rekonsiliasi harian |
| Cara pengujian | Sandbox/akun uji (OD-08) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

> Status: kerangka. Dilengkapi saat integrasi ini masuk Definition of Ready.
