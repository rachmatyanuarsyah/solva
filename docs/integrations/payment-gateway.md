# Integrasi: Payment gateway
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.2 · Sumber kebenaran untuk: integrasi Payment gateway

| Aspek | Isi |
|---|---|
| Rilis | R3, dijadwalkan sebelum SaaS GA |
| Tujuan dan arah data | Keluar: payment session, refund; masuk: webhook |
| Autentikasi | Kredensial + signature webhook |
| Penanganan kegagalan dan retry | Rekonsiliasi harian |
| Cara pengujian | Sandbox provider (OD-20) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

### Keputusan (OD-20, v.1.2)

- Payment gateway adalah **modul** (`payment.gateway`). Saat diaktifkan di halaman konfigurasi, company memilih salah satu provider yang didukung, lalu mengisi kredensial provider tersebut. Setiap provider adalah adapter terpisah yang mengikuti kontrak 11.1.
- Transfer manual tetap metode default dan tetap berjalan saat modul aktif (ADR-003).
- Modul dibangun **sebelum SaaS GA**, tidak di awal R3. Provider pertama dan daftar provider yang didukung dipilih saat modul masuk Definition of Ready.

> Status: kerangka. Dilengkapi saat integrasi ini masuk Definition of Ready.
