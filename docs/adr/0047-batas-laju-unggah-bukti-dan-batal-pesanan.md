# ADR-0047: Batas laju unggah bukti transfer dan batal pesanan

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0047

## Status

**Diterima (2026-12-23).** Ditetapkan pemilik produk (rachmatyanuarsyah) di percakapan kerja pada 2026-12-23 (DEC-R1A-30), menjawab temuan review independen PR #145 (kontrak S5). Melengkapi ADR-0046; ADR-0046 tidak diubah.

## Konteks

- [security.md](../security.md) 12.1 mewajibkan rate limit pada upload.
- Kontrak S5 ([`10`](../contracts/r1a/10-kontrak-pembayaran.md)) menambah tiga aksi publik dengan token order:
  - route unggah bukti `POST /uploads/payment-proof`;
  - `storefront.order.cancel`;
  - tautan email `/pesanan/akses/<token>`, yang memanggil `storefront.order.redeemLink`.
- ADR-0046 hanya memberi bucket untuk `cart.setLine` dan `order.checkout`. Memakai `storefront.checkout.ip` untuk unggahan akan menghabiskan kuota checkout pembeli di NAT bersama, dan mendorong captcha `ADAPTIVE` (kontrak `09` §6, ≥ 50% bucket).

## Keputusan

Penyimpanan dan perilaku sama dengan ADR-0045/0046: in-memory per proses di R1a, setiap panggilan dihitung, `RATE_LIMITED` dengan `Retry-After`. Alamat klien mengikuti ADR-0046. Angka tetap, bukan parameter:

| Bucket | Batas | Kunci | Dipakai |
|---|---|---|---|
| `storefront.upload.ip` | 20 / 10 menit | alamat klien | `POST /uploads/payment-proof` |
| `storefront.upload.order` | 5 / jam | order | `POST /uploads/payment-proof` |
| `storefront.order_action.ip` | 30 / 10 menit | alamat klien | `storefront.order.cancel`, `storefront.order.redeemLink` |

- Kedua bucket upload dihitung sebelum body dibaca: per IP lebih dulu, lalu per order setelah token diresolusi (read-only). Token acak mendapat 404 tanpa body dibaca atau disimpan.
- `storefront.upload.order` membatasi satu order yang tokennya bocor. Batas 10 bukti per payment (kontrak `10` §11) tetap berlaku.

## Alternatif yang ditolak

- **Memakai `storefront.checkout.ip`:** unggahan dan checkout berbagi kuota, dan captcha adaptif terpicu oleh pembeli yang sedang mengunggah bukti.
- **Tanpa batas, hanya batas 10 bukti per payment:** penyemprotan token acak ke route unggah tetap membaca body dan memanggil storage.

## Konsekuensi

- Server mencatat tiga bucket baru di modul batas laju yang sama.
- Saat server lebih dari satu instance, hitungan pindah ke Redis, sama dengan ADR-0045/0046.

## Rujukan

- [ADR-0046](0046-alamat-klien-lewat-storefront-dan-batas-laju-checkout.md)
- [security.md](../security.md) 12.1
- [Kontrak R1a 10](../contracts/r1a/10-kontrak-pembayaran.md) §4.1, §6.3, §7.2
