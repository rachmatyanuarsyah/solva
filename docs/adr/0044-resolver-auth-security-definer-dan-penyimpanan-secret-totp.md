# ADR-0044: Resolver auth `SECURITY DEFINER` dan penyimpanan secret TOTP

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0044

## Status

**Diterima (2026-12-18).** Ditetapkan pemilik produk (rachmatyanuarsyah) lewat instruksi langsung pada 2026-12-18, saat memilih cara login untuk router tRPC: "Fungsi DB khusus" dan "Tambah tabel secret TOTP". Menambah fungsi `SECURITY DEFINER` baru, sehingga sesuai ADR-0043 PR-nya **wajib** disetujui pemilik produk. Berlaku setelah PR yang memuat ADR ini di-merge.

## Konteks

Login STAFF dan pembacaan session tidak pernah berjalan ujung ke ujung di R0:

1. `auth.login` tidak membawa tenant (kontrak R0 `03` §5.2). Untuk membuat session STAFF, aplikasi harus menemukan tenant user lewat `tenant_memberships`, yang ber-RLS per tenant. `createSession` karena itu gagal tertutup dengan `MembershipResolutionUnavailableError`.
2. Setiap request membawa token session di cookie. Untuk membangun konteks (langkah 1 kontrak R0 `03` §2.1), aplikasi harus membaca `sessions` berdasarkan hash token sebelum tenant diketahui. `sessions` juga ber-RLS per tenant. `resolveSession` tanpa tenant melempar `SessionResolutionUnavailableError`.
3. ERD R0 tidak punya tempat menyimpan secret TOTP (DEF-41). `auth.mfa.verify` menolak semua kode.

## Keputusan

### 1. Dua fungsi resolver read-only

Pola sama dengan `resolve_storefront_by_host` (ADR-0034): `LANGUAGE sql`, `SECURITY DEFINER`, `SET search_path = pg_catalog, public, pg_temp` (`pg_temp` terakhir supaya tabel sementara tidak membayangi tabel yang dibaca; `resolve_storefront_by_host` disamakan), dimiliki `solva_resolver` (NOLOGIN BYPASSRLS), `REVOKE ALL … FROM PUBLIC`.

| Fungsi                                           | Masukan                                          | Keluaran                                                                                                                                                              | EXECUTE untuk        |
| ------------------------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `auth_resolve_staff_memberships(p_user_id uuid)` | id user yang **sudah** lolos verifikasi password | `(tenant_id, company_id)` untuk membership tenant `ACTIVE` pada tenant `ACTIVE`; `company_id` dari membership company `ACTIVE` pertama (urut `company_id`), atau NULL | `app_auth` saja      |
| `auth_find_session(p_token_hash text)`           | hash SHA-256 token session (64 hex)              | baris `sessions` tanpa `token_hash`/`csrf_secret_hash`                                                                                                                | `app_rw`, `app_auth` |

Batas:

- Tidak ada fungsi yang menulis.
- `auth_find_session` menolak masukan yang bukan 64 hex. Token adalah 256 bit acak, jadi hash tidak dapat ditebak.
- `auth_resolve_staff_memberships` hanya dapat dipanggil role auth, bukan koneksi trafik aplikasi.

### 2. Tabel `user_mfa_totp_secrets`

- Platform-scoped (tanpa `tenant_id`, seperti `user_credentials`): satu secret per user global.
- Kolom: `user_id` (PK, FK `users`); secret aktif `active_ciphertext`, `active_nonce`, `active_auth_tag`, `active_key_version`, `confirmed_at`; anti-replay `last_used_step`; enrolment tertunda `pending_ciphertext`, `pending_nonce`, `pending_auth_tag`, `pending_key_version`, `pending_recovery_hashes`, `pending_created_at`; penguncian `failed_attempts`, `locked_until`; `created_at`, `updated_at`. CHECK menjaga kelompok kolom aktif dan tertunda selalu lengkap atau kosong bersamaan.
- Secret dienkripsi aplikasi dengan **AES-256-GCM**. Kunci dari variabel lingkungan `MFA_SECRET_KEY` (32 byte, base64). Kunci tidak pernah ada di database atau repo. AAD = `solva:totp:v{key_version}:{user_id huruf kecil}`: ciphertext tidak dapat dipindah antar user dan versi kunci ikut diautentikasi. Gagal dekripsi → error bertipe `MFA_SECRET_UNDECRYPTABLE`, tanpa detail kriptografi.
- `app_rw` tidak punya akses sama sekali (sama dengan `user_credentials`, B4). Hanya `app_auth`.

### 3. Pertahanan faktor kedua (review independen PR #81)

- **Anti-replay (RFC 6238 §5.2):** langkah TOTP yang cocok wajib lebih besar dari `last_used_step`; pembaruan bersyarat atomik, jadi dua request paralel dengan kode yang sama tidak dua-duanya lolos.
- **Brute force:** rate limit per challenge **dan** per user (`auth.mfa.user`, 10 percobaan / 15 menit); challenge gugur setelah 3 kegagalan; MFA user terkunci 15 menit setelah 5 kegagalan berturut-turut (TOTP atau recovery code). Kegagalan di-commit; jawaban selalu `UNAUTHORIZED` yang sama.
- **Enrolment ulang aman:** `auth.mfa.enroll` menulis enrolment tertunda; secret dan batch recovery code lama tetap berlaku sampai procedure baru `auth.mfa.confirm` menerima kode dari secret baru (berlaku 15 menit). Bila MFA sudah aktif, enroll wajib membawa kode TOTP saat ini (step-up). Perubahan kontrak R0 `03` §5.3 dicatat di sini.
- **Inventaris SECURITY DEFINER:** `schema-lint` S5 menjaga daftar tertutup fungsi `SECURITY DEFINER` (pemilik `solva_resolver`, search_path terkunci, tanpa EXECUTE untuk PUBLIC, `app_rw` tidak dapat memanggil resolver membership). Grants test `0001_grants.sql` memeriksa hal yang sama.

## Alternatif ditolak

- **Kode toko di form login:** menambah langkah bagi user dan mengubah kontrak login.
- **Role koneksi `BYPASSRLS` untuk auth:** lebih luas daripada dua fungsi sempit; ADR-0034 sudah menolak role koneksi yang melewati RLS.
- **Secret TOTP tanpa enkripsi:** dump database akan membocorkan faktor kedua semua user.

## Konsekuensi

- `createSession` dan `resolveContext` dapat berjalan tanpa tenant diketahui lebih dulu.
- `schema-lint` L-8 mendapat entri allowlist baru `user_mfa_totp_secrets` (identitas global).
- Lingkungan yang menjalankan server wajib menyetel `MFA_SECRET_KEY`. Tanpa kunci, enrolment dan verifikasi TOTP gagal tertutup.
- Rotasi kunci: `key_version` disiapkan; prosedur rotasi menyusul.
- Challenge MFA masih di memori proses (R0): penguncian per user di database yang menjadi batas antar instance.
- User dengan membership di beberapa tenant masuk ke tenant ACTIVE pertama (urut `tenant_id`); pemilihan tenant saat login belum didukung.
- Menambah fungsi `SECURITY DEFINER` berikutnya berarti menambah baris allowlist S5 — tetap wajib approval pemilik (AGENTS.md §6).

## Rujukan

ADR-0034 · ADR-0043 · kontrak R0 `03` §2.1, §5.2 · DEF-41 · migration `0007_auth_resolvers_totp.sql`
