# Integrasi: RajaOngkir
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: integrasi RajaOngkir

| Aspek | Isi |
|---|---|
| Rilis | R3 |
| Tujuan dan arah data | Keluar: tarif, booking; masuk: tracking |
| Autentikasi | API key per company, dimasukkan di halaman konfigurasi; disimpan terenkripsi dan tidak pernah dikembalikan ke klien |
| Penanganan kegagalan dan retry | Fallback ke `FLAT_RATE` bila tarif gagal |
| Cara pengujian | Akun sandbox dan plan aktual (OD-19) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

### Keputusan (OD-19, v.1.1)

- RajaOngkir dipakai sebagai **agregator tarif dan API logistik**. Solva tidak membangun integrasi per kurir.
- Aktivasi per company: Owner/Admin memasukkan API key di halaman konfigurasi integrasi, sistem memvalidasi key dengan satu panggilan uji, lalu modul berstatus `ACTIVE`. Kegagalan validasi tidak mengaktifkan modul.
- RajaOngkir kini dioperasikan Komerce dan memakai API versi baru. Komerce dapat menerbitkan **API key terpisah per layanan** (mis. Shipping Cost dan Shipping Delivery/booking), sehingga form konfigurasi menyediakan kolom key per layanan yang dipakai. Nama layanan, base URL, dan header autentikasi **wajib dicek ke dokumentasi resmi** saat implementasi.
- Kapabilitas (tarif, booking, tracking, kurir yang tersedia) mengikuti plan akun tenant dan disimpan sebagai capability flag; fitur yang tidak tersedia disembunyikan, bukan gagal saat dipakai.
- Asal pengiriman (origin) diambil per warehouse; berat SKU wajib untuk SKU yang memakai tarif RajaOngkir (3.1.4).

> Status: kerangka. Dilengkapi saat integrasi ini masuk Definition of Ready.
