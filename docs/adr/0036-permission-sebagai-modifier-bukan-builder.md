# ADR-0036: `permission(...)` adalah modifier, bukan builder konteks

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0036

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02), menutup DEF-07.

## Konteks

10.2 mendaftar `permission(...)` sebagai salah satu dari enam "jenis procedure", sejajar dengan `tenantProcedure`. Tetapi `permission(...)` tidak punya konteks sendiri — ia butuh konteks dari builder lain. Sebagai builder mandiri ia tidak bisa dibangun.

## Keputusan

`permission(...)` adalah **modifier** yang dipasang di atas builder konteks, bukan builder mandiri:

```ts
companyProcedure.use(permission('payment.recordReceipt', 'COMPANY'))
```

Enam jenis procedure tetap enam, tetapi `permission` diklasifikasikan sebagai modifier. Urutan pemasangan mengikat: builder konteks dulu (7 langkah pemeriksaan konteks), baru modifier permission. Membalik urutan berarti cek permission berjalan tanpa konteks tenant/company — dan itu membocorkan keberadaan data lintas tenant.

## Alternatif yang ditolak

- **`permission(...)` sebagai builder mandiri.** Ditolak: tidak bisa dibangun tanpa konteks; memaksanya berarti menduplikasi 7 langkah pemeriksaan konteks di dalamnya.
- **Cek permission di dalam handler.** Ditolak: mudah terlupa, dan tidak bisa diverifikasi seragam oleh Code Reviewer.

## Konsekuensi

- Setiap procedure yang butuh permission wajib memakai modifier ini; tidak ada cek permission ad-hoc di handler.
- Permission yang tidak ada di `05-matriks-permission.md` ditolak saat build, bukan saat runtime.
- Scope permission (`TENANT`/`COMPANY`/`PLATFORM`) adalah argumen wajib, bukan default.

## Rujukan

Blueprint 10.2 · `docs/contracts/r0/03-kontrak-trpc.md` §2 · `docs/contracts/r0/05-matriks-permission.md` · DEF-07
