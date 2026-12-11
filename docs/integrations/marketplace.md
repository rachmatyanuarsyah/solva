# Integrasi: Marketplace pertama — Shopee
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.2 · Sumber kebenaran untuk: integrasi Marketplace pertama

| Aspek | Isi |
|---|---|
| Rilis | R3 |
| Tujuan dan arah data | Dua arah: order, stok, harga, settlement |
| Autentikasi | OAuth/app key provider (Shopee Open Platform) |
| Penanganan kegagalan dan retry | Reservasi `STOCK_EXCEPTION`, retry |
| Cara pengujian | Contract test (OD-07) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

### 11.3 Marketplace connector pertama [R3]

**Connector pertama: Shopee** (OD-07, diputuskan v.1.2). Akses API melalui Shopee Open Platform; syarat pendaftaran partner, proses persetujuan aplikasi, cakupan API, rate limit, dan webhook **wajib dicek ke dokumentasi resmi** sebelum masuk Definition of Ready. Kriteria evaluasi connector berikutnya: target pengguna, volume, akses API, order import, SKU mapping, sync stok/harga, pembatalan, fulfillment, retur/refund, settlement, dan webhook. Connector tidak boleh diklaim mendukung kapabilitas yang belum lulus contract test. Order marketplace tidak terlacak pixel web dan dilaporkan terpisah per channel (Bagian 16).

---

> Status: kerangka. Dilengkapi saat integrasi ini masuk Definition of Ready.
