# Integrasi: Accurate Online / Mekari Jurnal
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: integrasi Accurate Online / Mekari Jurnal

| Aspek | Isi |
|---|---|
| Rilis | R3 |
| Tujuan dan arah data | Keluar: jurnal/dokumen |
| Autentikasi | OAuth 2.0 (state/PKCE bila didukung) |
| Penanganan kegagalan dan retry | Retry, dead-letter, rekonsiliasi harian |
| Cara pengujian | Sandbox/akun uji (OD-21) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

### Keputusan (OD-21, v.1.1)

- Integrasi akuntansi adalah **modul** dengan pilihan provider di halaman konfigurasi. Maksimal satu provider aktif per company (ADR-005).
- **Accurate Online** dibangun lebih dulu (R3). **Mekari Jurnal** dibangun sebelum SaaS GA.

#### Konfigurasi Accurate Online

1. **Kredensial aplikasi:** input Client ID dan Client Secret. Disimpan terenkripsi; tidak pernah dikembalikan ke klien setelah disimpan.
2. **Otorisasi:** user diarahkan ke halaman login/otorisasi Accurate (OAuth), lalu kembali ke Solva. Token disimpan terenkripsi dan diperbarui otomatis.
3. **Pilihan database:** Solva menampilkan daftar database Accurate yang dapat diakses akun tersebut; user memilih **satu** database untuk company ini. Mengganti database setelah ada dokumen yang tersinkron memerlukan putus koneksi dan rekonsiliasi ulang.
4. **Pilihan gudang:** user memilih **semua gudang** atau **gudang tertentu** dari database Accurate, lalu memetakan setiap gudang Solva ke satu gudang Accurate. Transaksi dari gudang Solva yang tidak dipetakan tidak disinkronkan dan muncul di laporan kesehatan sinkronisasi.
5. **Mapping akun dan master** (3.1.15.10), lalu modul diaktifkan.

Alur OAuth, cara membuka database, endpoint, dan batas rate **wajib dicek ke dokumentasi resmi Accurate** saat implementasi.

> Status: kerangka. Dilengkapi saat integrasi ini masuk Definition of Ready.
