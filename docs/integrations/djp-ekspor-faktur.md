# Integrasi: Ekspor data faktur DJP
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: integrasi Ekspor data faktur DJP

| Aspek | Isi |
|---|---|
| Rilis | R1b |
| Tujuan dan arah data | File keluar untuk diimpor Finance ke sistem DJP |
| Autentikasi | — (file) |
| Penanganan kegagalan dan retry | Validasi skema sebelum ekspor |
| Cara pengujian | Contoh file dari dokumentasi resmi |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.
