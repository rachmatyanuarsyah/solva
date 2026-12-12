# ADR-0033: Kode error `INTERNAL_ERROR` dan `RATE_LIMITED` di luar daftar 10.3

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0033

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02). `INTERNAL_ERROR` (500) dan `RATE_LIMITED` (429) resmi masuk daftar kode error kontrak `03-kontrak-trpc.md` §5.

## Konteks

10.3 menetapkan daftar kode error sebagai sumber kebenaran. Daftar itu tidak memuat:

1. **Kode catch-all untuk exception tak tertangani.** Tanpa itu, setiap exception yang tidak terduga harus dipetakan ke kode yang salah makna — dan kode yang salah makna ditangani klien dengan cara yang salah (mis. `VALIDATION_FAILED` membuat klien menyorot field yang tidak salah).
2. **Kode rate limit.** Arsitektur menyatakan rate limit pada `auth.login`, `auth.mfa.verify`, dan `auth.mfa.useRecoveryCode`. Tanpa kode, klien tidak punya cara mengetahui bahwa ia harus menunggu, dan akan mencoba lagi segera — memperparah limit.

Ini DEF-18 di `docs/contracts/r0/07-doc-defects.md`.

## Keputusan

Tambahkan dua kode ke daftar 10.3:

| Kode | HTTP | Perilaku klien |
|---|---|---|
| `INTERNAL_ERROR` | 500 | Tampilkan "terjadi kesalahan", sertakan `correlationId` untuk support. Jangan retry otomatis. |
| `RATE_LIMITED` | 429 | Hormati `Retry-After`, backoff eksponensial. |

Keduanya adalah kode **R0**, bukan R1a: `INTERNAL_ERROR` dibutuhkan sejak procedure pertama berjalan, dan `RATE_LIMITED` dibutuhkan sejak `auth.login` ada (R0-09).

`INTERNAL_ERROR` **tidak boleh** membawa stack trace di `details` — hanya `correlationId`. Stack trace masuk log server, bukan wire.

## Alternatif yang ditolak

- **Memetakan exception tak tertangani ke `VALIDATION_FAILED`.** Menyesatkan klien dan menyembunyikan bug. Ditolak.
- **Mengembalikan 500 tanpa kode terstruktur.** Klien tidak bisa membedakan bug server dari kegagalan jaringan. Ditolak.
- **Menunda `RATE_LIMITED` ke R1a.** Rate limit sudah ada di R0; kode yang tidak ada berarti rate limit tidak bisa dikomunikasikan. Ditolak.

## Konsekuensi

- 10.3 bertambah dari 28 menjadi 30 kode. Dokumen blueprint perlu pembaruan; sampai itu terjadi, ADR ini yang berlaku.
- `AppErrorShape` tidak berubah bentuk — hanya `ErrorCode` yang bertambah.
- Uji: T-17 (`INTERNAL_ERROR` tanpa stack trace), T-18 (`RATE_LIMITED` dengan `Retry-After`).

## Rujukan

10.3 (kode error); 10.2 (procedure); `docs/contracts/r0/03-kontrak-trpc.md` §5;
DEF-18 di `07-doc-defects.md`.
