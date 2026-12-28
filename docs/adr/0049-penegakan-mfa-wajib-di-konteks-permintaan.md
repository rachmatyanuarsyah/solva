# ADR-0049: Penegakan MFA wajib di konteks permintaan

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0049

## Status

**Diterima (2026-12-28).** Ditetapkan pemilik produk (rachmatyanuarsyah) di percakapan kerja pada 2026-12-28 (Opsi A). Melengkapi ADR-0044 dan ADR-0045. Bentuk error ADR-0042 §3 tetap berlaku; tempat penegakannya untuk staf pindah dari login ke setiap permintaan.

## Konteks

- 3.1.2.5 mewajibkan MFA untuk Owner, Tenant Administrator, dan Finance. Rancangan awal menolaknya saat `auth.login`.
- Penolakan saat login tidak dapat dipakai. Pendaftaran MFA pertama membutuhkan sesi (`auth.mfa.enroll` adalah `tenantProcedure`, ADR-0045), sehingga Owner baru tidak akan pernah bisa mendaftar.
- Login terjadi sebelum tenant diketahui, sedangkan role tenant hanya terbaca di dalam konteks tenant (RLS). Role juga dapat diberikan setelah sesi dibuat.

## Keputusan

1. **Login staf** dengan password yang benar tetap menghasilkan sesi. Bila MFA sudah aktif, faktor kedua tetap diminta sebelum sesi dibuat.
2. **Setiap permintaan staf** memeriksa: bila pengguna memegang role wajib MFA lewat assignment aktif apa pun di tenant itu (tenant, company, cabang, atau gudang) dan sesinya belum memenuhi MFA, permintaan ditolak `FORBIDDEN` dengan `details.reason`:
   - `MFA_ENROLLMENT_REQUIRED` bila MFA belum aktif;
   - `MFA_VERIFICATION_REQUIRED` bila MFA sudah aktif tetapi sesi ini dibuat tanpa faktor kedua. Pengguna perlu masuk ulang.
3. **Yang tetap terbuka** tanpa MFA: `context.me`, `auth.mfa.enroll`, `auth.mfa.confirm`, dan `auth.logout`. `context.me` menjawab `mfaRequired` dan `mfaEnrolled`, dan `permissions` kosong selama sesi tertahan. Semua procedure lain dan route unggah staf ditolak. Penolakan adalah bawaan; pengecualian ditulis satu per satu.
4. **`auth.mfa.confirm`** yang berhasil menandai sesi yang dipakai mendaftar sebagai memenuhi MFA, sehingga pengguna langsung bekerja. Sesi lain milik pengguna itu yang belum memenuhi MFA dicabut.
5. **Pemeriksaan dibaca ulang setiap permintaan.** Pengguna yang baru diberi role wajib MFA tertahan pada permintaan berikutnya.
6. **Audience `PLATFORM`** tetap ditolak saat login bila MFA belum aktif; cara pendaftarannya ditetapkan bersama platform console (R1b).
7. **Production gagal start** bila `MFA_SECRET_KEY` kosong. Tanpa kunci itu tidak ada yang dapat mendaftar, dan semua Owner akan tertahan.
8. **Layar.** Selama tertahan, admin hanya menampilkan pendaftaran MFA dan tombol keluar: kata sandi, kode QR dan kunci teks, kode dari aplikasi autentikator, lalu 10 recovery code yang ditampilkan sekali. Kode QR dibuat di browser; kunci tidak dikirim ke layanan lain.

## Alternatif ditolak

- **Tolak saat login dan daftar lewat tautan email (Opsi B):** menambah jalur masuk baru yang keamanannya bergantung pada kotak email, dan butuh alur email yang belum ada.
- **Hanya peringatan di dashboard:** tidak memenuhi 3.1.2.5.
- **Menyimpan "wajib MFA" di sesi saat login:** basi bila role berubah.

## Konsekuensi

- Pengguna Owner, Tenant Administrator, dan Finance yang belum punya MFA tertahan di layar pendaftaran setelah rilis ini.
- Kehilangan aplikasi autentikator **dan** semua recovery code berarti tidak bisa masuk sampai break-glass tersedia (R1b, security 12.3). Recovery code wajib disimpan, dan Owner kedua disarankan (3.1.2.5).
- Role kustom tidak mewajibkan MFA walau memuat izin yang sama; tidak berubah dari 3.1.2.5.
- Satu pembacaan role tambahan per permintaan staf yang sesinya belum memenuhi MFA. Sesi yang sudah memenuhi MFA tidak membayar apa pun.

## Acceptance test

| ID | Isi |
|---|---|
| T-19 | Untuk Owner, Tenant Administrator, dan Finance tanpa MFA, dengan assignment `TENANT` maupun `COMPANY`: login berhasil, keempat pengecualian terbuka, dan **setiap** procedure lain serta route unggah staf → `FORBIDDEN` `MFA_ENROLLMENT_REQUIRED` [K] |
| T-20 | Sesudah `confirm`, sesi yang sama terbuka penuh; sesi lama tanpa MFA dicabut |
| T-21 | Role diberikan di tengah sesi → permintaan berikutnya tertahan. MFA aktif tetapi sesinya tanpa faktor kedua → `MFA_VERIFICATION_REQUIRED` |
| T-22 | Role yang tidak wajib MFA bekerja tanpa MFA |
| T-23 | Server production tanpa `MFA_SECRET_KEY` gagal start |

## Rujukan

3.1.2.5 · ADR-0042 §3 · ADR-0044 · ADR-0045 · kontrak R0 `03` §2.1, §5.3 · security.md 12.3
