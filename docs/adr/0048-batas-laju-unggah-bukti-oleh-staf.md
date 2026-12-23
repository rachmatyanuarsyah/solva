# ADR-0048: Batas laju unggah bukti transfer oleh staf

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0048

## Status

**Diterima (2026-12-24).** Ditetapkan pemilik produk (rachmatyanuarsyah) di percakapan kerja pada 2026-12-24 (DEC-R1A-37), menjawab temuan review independen PR #167 (unggah bukti oleh staf). Melengkapi ADR-0047 untuk varian staf; ADR-0047 tidak diubah dan tetap berlaku untuk varian customer.

## Konteks

- Kontrak [`10`](../contracts/r1a/10-kontrak-pembayaran.md) §7.3 menambah varian staf pada `POST /uploads/payment-proof` (header `X-Order-Id`, session admin, permission `payment.proof.review`).
- Teks awal §7.3 memakai bucket ADR-0047 `storefront.upload.order` (5 / jam per order) untuk varian staf juga. Bucket itu dibuat untuk membatasi order yang tokennya bocor, dan dihitung bersama dengan unggahan customer. Akibatnya:
  - customer yang mengunggah ulang 5 kali (gagal pun dihitung) menahan unggahan staf untuk order itu sampai 1 jam;
  - staf yang salah memilih file beberapa kali menghabiskan jatah customer.
- Staf sudah terautentikasi, punya permission, dan tercatat di audit. Risiko yang perlu dibatasi adalah session yang dicuri atau skrip yang tidak terkendali: kuncinya pengguna, bukan order.

## Keputusan

Penyimpanan dan perilaku sama dengan ADR-0045/0046/0047: in-memory per proses di R1a, setiap panggilan dihitung, `RATE_LIMITED` dengan `Retry-After`. Angka tetap, bukan parameter:

| Bucket | Batas | Kunci | Dipakai |
|---|---|---|---|
| `admin.upload.user` | 30 / 10 menit | user id | `POST /uploads/payment-proof` varian staf (`X-Order-Id`) |

- Dihitung setelah session, company, dan permission `payment.proof.review` terverifikasi, sebelum order dicari dan sebelum body dibaca. Panggilan yang ditolak sebelum titik itu (Origin, session, permission, header `X-Order-Id`/`Idempotency-Key` tidak sah) tidak dihitung.
- Varian staf **tidak** memakai `storefront.upload.ip` maupun `storefront.upload.order`; varian customer tetap memakai keduanya (ADR-0047).
- Batas 10 bukti per payment (kontrak `10` §11) dan satu bukti `SUBMITTED` per payment tetap berlaku untuk kedua varian.

## Alternatif yang ditolak

- **Tetap memakai `storefront.upload.order` bersama customer:** staf bisa tertahan sampai 1 jam di order storefront yang berulang kali diunggah bukti oleh customer.
- **Bucket per order terpisah untuk staf:** tidak membatasi satu session yang menyapu banyak order; kunci pengguna menutup risiko itu dan juga membatasi per order secara tidak langsung.

## Konsekuensi

- Server mencatat satu bucket baru di modul batas laju yang sama.
- Saat server lebih dari satu instance, hitungan pindah ke Redis, sama dengan ADR-0045/0046/0047.

## Rujukan

- [ADR-0047](0047-batas-laju-unggah-bukti-dan-batal-pesanan.md)
- [security.md](../security.md) 12.1
- [Kontrak R1a 10](../contracts/r1a/10-kontrak-pembayaran.md) §7.3
