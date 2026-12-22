# ADR-0046: Alamat klien lewat storefront dan batas laju cart/checkout

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0046

## Status

**Diterima (2026-12-22).** Ditetapkan pemilik produk (rachmatyanuarsyah) di percakapan kerja pada 2026-12-22, menjawab blocker review independen PR #138 (kontrak S4). Melengkapi ADR-0045; ADR-0045 tidak diubah.

## Konteks

- ADR-0045 menetapkan alamat klien: `X-Forwarded-For` hanya dibaca bila socket berasal dari proxy tepercaya (`TRUSTED_PROXY_CIDRS`), dari entri paling kanan yang bukan proxy tepercaya. Keputusannya meminta daftar diisi "alamat Caddy saja". Bagian Konsekuensi ADR-0045 sudah menyebut bahwa storefront SSR memanggil server langsung, dan bahwa storefront kelak masuk daftar proxy tepercaya. Keputusan itu ditunda sampai login customer dibangun.
- Checkout guest (S4, kontrak [`09`](../contracts/r1a/09-kontrak-checkout.md)) dibangun lebih dulu. Batas order belum lunas per IP (3.1.3.4, `checkout.guest.max_unpaid_orders_per_ip`, default 5) memerlukan alamat klien. Tanpa keputusan ini server melihat alamat container `apps/storefront` untuk semua guest, jadi lima order belum lunas mengunci checkout seluruh storefront (DEF-R1A-54).
- [security.md](../security.md) 12.1 mewajibkan rate limit pada checkout. `cart.setLine` adalah procedure publik yang membuat baris database untuk setiap token baru.

## Keputusan

### 1. Storefront sebagai proxy tepercaya kedua

- Alamat `apps/storefront` di jaringan Docker (alamat tetap, `/32` atau `/128`) **boleh** dimasukkan ke `TRUSTED_PROXY_CIDRS` bersama alamat Caddy. Aturan baca ADR-0045 tidak berubah.
- Storefront **wajib menambahkan** alamat socket yang ia lihat ke `X-Forwarded-For` pada setiap panggilan ke server (header masuk + `, {alamat socket}`). Storefront tidak meneruskan alamat yang ditulis klien sebagai entri paling kanan, dan tidak membuang entri lain.
- Rantai production: klien → Caddy (menambahkan alamat klien) → storefront (menambahkan alamat Caddy) → server. Server melewati alamat storefront dan Caddy (keduanya tepercaya), lalu mengambil alamat klien.
- Tanpa Caddy di depan storefront (dev), entri yang ditambahkan storefront adalah alamat klien itu sendiri. Hasilnya tetap benar.

### 2. Bucket batas laju storefront

Penyimpanan dan perilaku sama dengan ADR-0045 (in-memory per proses di R1a, setiap panggilan dihitung, `RATE_LIMITED` dengan `Retry-After`). Angka tetap, bukan parameter:

| Bucket | Batas | Kunci | Procedure |
|---|---|---|---|
| `storefront.cart.ip` | 300 / 5 menit | alamat klien | `cart.setLine` |
| `storefront.cart.token` | 120 / 5 menit | cart token | `cart.setLine` |
| `storefront.checkout.ip` | 20 / 10 menit | alamat klien | `order.checkout` |

Angka dipilih longgar untuk NAT bersama (satu kantor atau satu jaringan seluler): 20 percobaan checkout per 10 menit masih di atas batas order belum lunas per IP (5), sehingga batas bisnis 3.1.3.4 yang menentukan, dan bucket hanya memutus penyemprotan.

## Alternatif yang ditolak

- **Hanya Caddy di daftar, storefront meneruskan header klien apa adanya:** server membaca entri paling kanan yang ditulis klien; setiap klien dapat memilih bucket sendiri.
- **Storefront mengirim alamat klien di header khusus (`X-Solva-Client-Ip`):** butuh aturan baca kedua di server; ADR-0045 sudah memberi satu aturan untuk semua proxy.
- **Tanpa batas per IP sampai login customer:** batas 3.1.3.4 dan rate limit 12.1 tidak terpenuhi saat go-live.
- **Angka sebagai parameter:** parameter baru harus masuk parameters.md; angka ini teknis dan sama untuk semua tenant, sama seperti `auth.ip`.

## Konsekuensi

- Runbook deployment menambah alamat tetap storefront (`ipv4_address` compose) ke `TRUSTED_PROXY_CIDRS`.
- Setiap alamat di daftar dapat memilih bucket lewat header. Storefront menjadi bagian dari batas kepercayaan yang sama dengan Caddy; kompromi container storefront membuka throttle per IP (bukan isolasi data).
- Saat server lebih dari satu instance, hitungan pindah ke Redis (sama dengan ADR-0045).
- DEF-R1A-54 diselesaikan oleh ADR ini.

## Rujukan

- [ADR-0045](0045-throttle-login-per-ip-dan-reauth-enrolment-mfa-pertama.md)
- [security.md](../security.md) 12.1, 12.7 (risiko penahanan stok oleh bot)
- [Kontrak R1a 09](../contracts/r1a/09-kontrak-checkout.md) §3.1, §4.1
