# Integrasi: Provider email transaksional (OD-15)
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1.2 · Sumber kebenaran untuk: integrasi Provider email transaksional (OD-15)

| Aspek | Isi |
|---|---|
| Rilis | R1a |
| Tujuan dan arah data | Keluar: email notifikasi |
| Autentikasi | API key per deployment |
| Penanganan kegagalan dan retry | Retry, dead-letter, status per pengiriman |
| Cara pengujian | Sandbox provider; inbox uji |
| Provider | **Resend** (R1a); jalur pindah: Amazon SES (OD-15) |

Kontrak adapter umum: [README.md](README.md). Endpoint, nama event, batas rate, dan format provider **wajib dicek ke dokumentasi resmi saat implementasi**; file ini tidak menetapkan angka provider.

### Keputusan (OD-15, v.1.2)

- **Provider R1a: Resend**, lewat adapter email yang mengikuti kontrak 11.1. Alasan: integrasi tercepat untuk R1a. Pengiriman lewat API (bukan SMTP), karena port SMTP keluar di droplet dapat diblokir penyedia hosting.
- **Jalur pindah: Amazon SES** saat volume atau biaya membutuhkannya. Perpindahan hanya mengganti adapter dan konfigurasi; modul notifikasi (3.1.17) tidak berubah.
- Gmail atau kotak surat pribadi **dilarang** dipakai sebagai pengirim email transaksional.
- **Domain pengirim:**
  - Tenant pertama (R1a): email dikirim dari domain toko sendiri yang diverifikasi di provider dengan SPF, DKIM, dan DMARC (3.1.17).
  - Tenant lain (SaaS): default dikirim dari domain pengirim Solva dengan nama toko sebagai nama pengirim dan alamat balasan (reply-to) toko. Domain kustom per tenant menjadi opsi sebelum SaaS GA, bila provider mendukung verifikasi banyak domain lewat API.
- Status per pengiriman (terkirim, bounce, complaint) diterima lewat webhook provider dan disimpan di `notification_deliveries`.
- Harga, kuota, endpoint, dan fitur verifikasi domain **wajib dicek ke dokumentasi resmi** saat implementasi.
