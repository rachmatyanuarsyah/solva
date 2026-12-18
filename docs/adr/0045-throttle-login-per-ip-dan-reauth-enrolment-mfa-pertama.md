# ADR-0045: Throttle login per IP dan password ulang untuk enrolment MFA pertama

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0045

## Status

**Diterima (2026-12-18).** Ditetapkan pemilik produk (rachmatyanuarsyah) di percakapan kerja pada 2026-12-18, menjawab issue #84 (`decision-needed`): Opsi A untuk kedua pertanyaan. Melengkapi ADR-0044; ADR-0044 tidak diubah.

## Konteks

Review independen PR #83 (router tRPC) menemukan dua celah yang butuh keputusan pemilik:

1. **Throttle login hanya per email.** `auth.login` dibatasi per email, in-memory per proses. Satu alamat dapat mencoba banyak akun tanpa batas, sementara siapa pun dapat mengunci email yang ia ketahui. Server berada di belakang Caddy (production: satu droplet, jaringan Docker; [deployment.md](../deployment.md) §13.2), jadi alamat socket yang dilihat server adalah alamat Caddy. Alamat klien hanya ada di header `X-Forwarded-For`, yang dapat dipalsukan bila dipercaya tanpa syarat.
2. **Enrolment MFA pertama tanpa autentikasi ulang.** Saat MFA belum aktif, `auth.mfa.enroll` hanya butuh session tenant (cookie berlaku 8 jam). Session yang dibajak dapat mendaftarkan TOTP milik penyerang sebelum pemiliknya sempat. Setelah MFA aktif, enrolment ulang sudah wajib kode TOTP saat ini (ADR-0044 §3).

## Keputusan

### 1. Throttle per IP dengan daftar proxy tepercaya

- Alamat klien ditentukan sebagai berikut:
  - Bila alamat socket **termasuk** daftar proxy tepercaya, alamat klien = entri **paling kanan** `X-Forwarded-For` yang bukan proxy tepercaya. Entri paling kanan ditambahkan oleh proxy kita sendiri, jadi entri sebelah kirinya yang ditulis klien tidak pernah dipercaya.
  - Bila tidak, alamat klien = alamat socket. `X-Forwarded-For` diabaikan.
- Daftar proxy tepercaya = parameter platform `platform.trusted_proxy_cidrs` ([parameters.md](../requirements/parameters.md)), dibaca dari variabel lingkungan `TRUSTED_PROXY_CIDRS` (daftar IP/CIDR dipisah koma). Default kosong: tidak ada proxy dipercaya. Isi sesempit mungkin — alamat Caddy saja (`/32` atau `/128`): setiap alamat di daftar boleh memilih bucket-nya sendiri lewat header. Prefix `/0` dan entri rusak ditolak saat start.
- **Production gagal start** bila daftar kosong (`NODE_ENV=production`): tanpa daftar, semua klien terlihat sebagai alamat Caddy dan satu sumber dapat mengunci login seluruh platform.
- Bucket baru `auth.ip`: **100 percobaan / 5 menit per alamat klien**, berlaku bersama untuk `auth.login`, `auth.mfa.verify`, dan `auth.mfa.useRecoveryCode`. Batas per email (`auth.login`) dan per user (`auth.mfa.user`, ADR-0044) tetap berlaku. Setiap panggilan dihitung, termasuk yang berhasil; login dengan MFA memakai dua panggilan (login + verify). Batas 100 memberi ruang untuk ±40 staf di belakang satu NAT login bersamaan, dan tetap memutus penyemprotan password. Melewati batas → `RATE_LIMITED` (kontrak R0 `03`), sama dengan batas lain.
- Penyimpanan hitungan tetap in-memory per proses (R1a: satu instance server). Saat server berjalan lebih dari satu instance, hitungan pindah ke Redis (sudah ada di arsitektur untuk BullMQ) — dicatat sebagai ketergantungan, bukan bagian ADR ini.

### 2. Password ulang untuk enrolment MFA pertama

- `auth.mfa.enroll` mendapat input `currentPassword`:
  - **wajib** bila user belum punya MFA aktif;
  - diabaikan bila MFA sudah aktif — di sana `currentTotpCode` yang wajib (ADR-0044).
- Password salah atau tidak ada → `UNAUTHORIZED`, pesan sama dengan kegagalan auth lain. Kegagalan dihitung ke bucket `auth.mfa.user` (per user) supaya password tidak dapat ditebak lewat endpoint ini.
- Perubahan kontrak R0 `03` §5.3 dicatat di sini.

## Alternatif ditolak

- **Throttle di Caddy saja (Opsi B):** butuh build Caddy custom dengan plugin rate limit; tidak tahu email/user; tidak dapat menjawab dengan error kontrak `RATE_LIMITED`.
- **Mempercayai `X-Forwarded-For` tanpa daftar proxy:** throttle mudah dielakkan dengan header palsu.
- **Enrolment hanya dalam N menit setelah login (Opsi B #84):** penyerang yang memegang cookie baru tetap berada di dalam jendela waktu itu.
- **Menerima risiko (Opsi C #84):** role yang wajib MFA (Owner, Tenant Admin, Finance) adalah akun paling berharga.

## Konsekuensi

- Production wajib mengisi `TRUSTED_PROXY_CIDRS` dengan alamat Caddy di jaringan Docker (alamat tetap, mis. lewat `ipv4_address` compose); server menolak start bila kosong. Runbook deployment memuat langkah ini.
- Kantor dengan banyak staf di belakang satu NAT berbagi bucket per IP (100 / 5 menit).
- Caddy `reverse_proxy` menulis alamat klien sebagai entri paling kanan `X-Forwarded-For` (header dari klien yang tidak tepercaya tidak diteruskan apa adanya), jadi aturan "paling kanan yang bukan proxy" menghasilkan alamat klien. Proxy lain yang kelak masuk daftar wajib MENAMBAHKAN alamat klien, bukan meneruskan header klien.
- Password salah saat enrolment pertama memakai bucket per user `auth.mfa.user` yang sama dengan verifikasi MFA: pemegang session curian dapat menghabiskannya dan menunda verifikasi MFA user itu sampai 15 menit. Diterima: sama dengan perilaku enrolment ulang (ADR-0044), dan lebih baik daripada membuka tebakan password.
- Layar enrolment MFA di web meminta password saat MFA belum aktif.
- Storefront SSR memanggil server langsung (bukan lewat Caddy). Login customer lewat storefront (R1a berikutnya) wajib meneruskan alamat klien dengan aturan yang sama: storefront masuk daftar proxy tepercaya dan menambahkan `X-Forwarded-For`. Diputuskan saat login customer dibangun.

## Rujukan

ADR-0044 · issue #84 · PR #83 (review independen) · kontrak R0 `03` §5.3 · deployment.md §13.2
