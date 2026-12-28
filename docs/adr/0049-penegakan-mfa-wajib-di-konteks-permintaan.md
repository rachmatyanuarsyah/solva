# ADR-0049: Penegakan MFA wajib di konteks permintaan

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0049

## Status

**Diterima (2026-12-28).** Ditetapkan pemilik produk (rachmatyanuarsyah) di percakapan kerja pada 2026-12-28 (Opsi A). Melengkapi ADR-0044 dan ADR-0045. Bentuk error ADR-0042 §3 tetap berlaku; tempat penegakannya untuk staf pindah dari login ke setiap permintaan.

## Konteks

- 3.1.2.5 mewajibkan MFA untuk Owner, Tenant Administrator, dan Finance. Rancangan awal menolaknya saat `auth.login`.
- Penolakan saat login tidak dapat dipakai. Pendaftaran MFA pertama membutuhkan sesi (`auth.mfa.enroll` adalah `tenantProcedure`, ADR-0045), sehingga Owner baru tidak akan pernah bisa mendaftar.
- Login terjadi sebelum tenant diketahui, sedangkan role tenant hanya terbaca di dalam konteks tenant (RLS). Role juga dapat diberikan setelah sesi dibuat.

## Keputusan

1. **Login staf** dengan password yang benar tetap menghasilkan sesi, apa pun role penggunanya. Bila MFA sudah aktif, faktor kedua tetap diminta sebelum sesi dibuat.
2. **Setiap permintaan staf** memeriksa: bila pengguna memegang role wajib MFA lewat assignment aktif apa pun di tenant itu (tenant, company, cabang, atau gudang) dan sesinya belum memenuhi MFA, permintaan ditolak `FORBIDDEN` dengan `details.reason`:
   - `MFA_ENROLLMENT_REQUIRED` bila MFA belum aktif;
   - `MFA_VERIFICATION_REQUIRED` bila MFA sudah aktif tetapi sesi ini dibuat tanpa faktor kedua. Pengguna perlu masuk ulang.

   "MFA aktif" dibaca dari `users.mfa_enrolled_at`. Posisinya **langkah 4b** kontrak R0 `03` §2.1: setelah tenant dinyatakan aktif, sebelum company diperiksa, dengan query sendiri selama `app.company_id` belum dipasang. Sesudah company dipasang, RLS menyembunyikan assignment tingkat tenant dan company lain, sehingga pemeriksaan akan meloloskan Owner.
3. **Cakupan:** seluruh `tenantProcedure`, `companyProcedure`, dan route unggah staf. Yang tetap terbuka: `context.me`, `auth.mfa.enroll`, dan `auth.mfa.confirm`. Procedure publik (login, verifikasi faktor kedua, logout) dan storefront tidak berubah. `context.me` menjawab `mfaRequired` dan `mfaEnrolled`, dan `permissions` kosong selama sesi tertahan. Penolakan adalah bawaan; pengecualian ditulis satu per satu.
4. **`auth.mfa.confirm`** yang berhasil dari sesi yang belum memenuhi MFA menerbitkan **sesi baru** yang memenuhi MFA, dengan company pilihan yang sama. Semua sesi staf pengguna itu di tenant tersebut yang belum memenuhi MFA, termasuk sesi pemanggil, dicabut. Token lama tidak pernah naik hak, supaya cookie yang bocor sebelum pendaftaran tidak ikut terbuka. Bila penerbitan sesi gagal setelah MFA aktif, pengguna masuk ulang dengan faktor kedua; sesi lama tetap tertahan.
5. **Pemeriksaan dibaca ulang setiap permintaan.** Pengguna yang baru diberi role wajib MFA tertahan pada permintaan berikutnya.
6. **Audience `PLATFORM`** tetap ditolak saat login bila MFA belum aktif; cara pendaftarannya ditetapkan bersama platform console (R1b). Role platform tidak memengaruhi login staf, karena sesi staf tidak membawa hak platform.
7. **Production gagal start** (`NODE_ENV=production`, termasuk staging) bila `MFA_SECRET_KEY` kosong. Tanpa kunci itu tidak ada yang dapat mendaftar, dan semua Owner akan tertahan. Di lokal kunci itu dibutuhkan untuk bekerja sebagai Owner.
8. **Layar.** Selama tertahan, admin hanya menampilkan pendaftaran MFA dan tombol keluar: kata sandi, lalu kode QR, kunci teks, dan 10 recovery code yang ditampilkan sekali, lalu kode dari aplikasi autentikator. Recovery code tampil **sebelum** konfirmasi, dan pengguna menyatakan sudah menyimpannya. Kode QR dibuat di browser; kunci tidak dikirim ke layanan lain.

## Alternatif ditolak

- **Tolak saat login dan daftar lewat tautan email (Opsi B):** menambah jalur masuk baru yang keamanannya bergantung pada kotak email, dan butuh alur email yang belum ada.
- **Hanya peringatan di dashboard:** tidak memenuhi 3.1.2.5.
- **Menyimpan "wajib MFA" di sesi saat login:** basi bila role berubah.

## Konsekuensi

- Pengguna Owner, Tenant Administrator, dan Finance yang belum punya MFA tertahan di layar pendaftaran setelah rilis ini.
- Kehilangan aplikasi autentikator **dan** semua recovery code berarti tidak bisa masuk sampai break-glass tersedia (R1b, security 12.3). Recovery code wajib disimpan, dan Owner kedua disarankan (3.1.2.5).
- Role kustom tidak mewajibkan MFA walau memuat izin yang sama; tidak berubah dari 3.1.2.5.
- Akun yang belum mendaftarkan MFA hanya dilindungi kata sandi: siapa pun yang mengetahui kata sandinya dapat mendaftarkan autentikatornya sendiri lebih dulu. Karena itu Owner sebaiknya mendaftar segera setelah tenant dibuat. Email pemberitahuan saat MFA diaktifkan belum ada.
- Satu pembacaan role tambahan per permintaan staf yang sesinya belum memenuhi MFA. Sesi yang sudah memenuhi MFA tidak membayar apa pun.

## Acceptance test

| ID | Isi |
|---|---|
| T-19 | Untuk Owner, Tenant Administrator, dan Finance tanpa MFA, dengan assignment `TENANT` maupun `COMPANY`: login berhasil, ketiga pengecualian §3 dan logout terbuka, dan **setiap** procedure staf lain serta route unggah staf → `FORBIDDEN` `MFA_ENROLLMENT_REQUIRED`, juga tanpa membership company [K] |
| T-20 | Sesudah `confirm`, sesi baru terbuka penuh dengan company yang sama; cookie lama dan sesi lain tanpa MFA → `UNAUTHORIZED` [K] |
| T-21 | Role diberikan di tengah sesi → permintaan berikutnya tertahan. MFA aktif tetapi sesinya tanpa faktor kedua → `MFA_VERIFICATION_REQUIRED` |
| T-22 | Role yang tidak wajib MFA bekerja tanpa MFA |
| T-23 | Server production tanpa `MFA_SECRET_KEY` gagal start |

## Rujukan

3.1.2.5 · ADR-0042 §3 · ADR-0044 · ADR-0045 · kontrak R0 `03` §2.1, §5.3 · security.md 12.3
