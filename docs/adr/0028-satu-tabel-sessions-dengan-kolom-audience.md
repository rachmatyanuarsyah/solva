# ADR-0028: Satu tabel `sessions` dengan kolom `audience`, bukan tiga tabel

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0028

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02). Bentuk satu tabel `sessions` + kolom `audience` sudah diimplementasikan migration `0001_tenancy_core.sql` (R0-06, PR #31).

## Konteks

3.1.2.1 menyatakan: "Session staf, customer, dan platform memakai cookie dan
audiens berbeda." 9.3 mencantumkan satu tabel `sessions`. Dokumen tidak
menetapkan apakah "audiens berbeda" berarti tiga tabel, tiga skema cookie, atau
satu tabel dengan kolom pembeda.

Tiga audiens punya kebutuhan yang berbeda tajam:

| | STAFF | CUSTOMER | PLATFORM |
|---|---|---|---|
| Terikat tenant | ya | ya | **tidak** |
| Terikat company | opsional | **wajib** | tidak |
| Terikat storefront | tidak | **wajib** | tidak |
| MFA | wajib untuk role privileged | tidak | **wajib** |
| Umur session | 8 jam | 30 hari | 1 jam |
| Cookie | `solva_staff` | `solva_cust` | `solva_plat` |

Yang **sama** di ketiganya: token opaque, hash token, CSRF secret, `issued_at`,
`last_seen_at`, `expires_at`, `revoked_at`, rotasi, pencabutan, audit.

## Keputusan

**Satu tabel `sessions` dengan kolom `audience` (`STAFF` | `CUSTOMER` |
`PLATFORM`), ditambah tiga `CHECK` yang memaksa bentuk konteks per audiens.**

```sql
CHECK (audience <> 'PLATFORM' OR (tenant_id IS NULL AND company_id IS NULL AND storefront_id IS NULL))
CHECK (audience <> 'CUSTOMER' OR (tenant_id IS NOT NULL AND company_id IS NOT NULL AND storefront_id IS NOT NULL))
CHECK (audience <> 'STAFF'    OR tenant_id IS NOT NULL)
```

Pemisahan audiens ditegakkan di **dua** tempat, bukan di jumlah tabel:

1. **Transport:** nama cookie berbeda, `Path`/`Domain` berbeda, `SameSite`
   berbeda. Cookie staf tidak pernah dikirim ke host storefront.
2. **Schema:** tiga `CHECK` di atas. Session `PLATFORM` yang mencoba membawa
   `tenant_id` ditolak database, bukan ditolak kode.

## Alternatif yang ditolak

- **Tiga tabel (`staff_sessions`, `customer_sessions`, `platform_sessions`).**
  Pemisahan terlihat lebih tegas, tetapi menggandakan: tiga jalur rotasi, tiga
  jalur pencabutan, tiga jalur audit, tiga query "cabut semua session user ini".
  Setiap bug yang diperbaiki di satu jalur harus diperbaiki di dua lainnya — dan
  pada praktiknya satu akan tertinggal. Keamanan tidak datang dari jumlah tabel;
  ia datang dari `CHECK` dan dari transport.
- **Satu tabel tanpa `audience`, membedakan lewat nullability.** Tidak bisa
  dibedakan: session staf tenant-level dan session platform sama-sama punya
  `tenant_id NULL` pada beberapa kasus. `audience` eksplisit menghilangkan
  ambiguitas itu.
- **Session di Redis saja, tanpa tabel.** Pencabutan dan audit menjadi tidak
  tahan restart; "siapa masih login" tidak bisa dijawab setelah Redis flush.
  Redis tetap dipakai untuk rate limit, bukan untuk sumber kebenaran session.

## Konsekuensi

- **Satu jalur kode** untuk rotasi, pencabutan, pembersihan, dan audit session.
- **`audience` wajib diperiksa di setiap builder procedure** (`03-kontrak-trpc.md`
  §2.1 langkah 2). Session `CUSTOMER` yang memanggil `tenantProcedure` ditolak
  `FORBIDDEN`.
- **Index harus memuat `audience`** untuk query "session aktif user ini per
  audiens": `(user_id, audience) WHERE revoked_at IS NULL`.
- **Risiko yang diterima:** satu tabel berarti satu `DELETE` yang salah bisa
  mencabut session lintas audiens. Mitigasi: pencabutan selalu lewat
  `auth.session.revoke` dengan `sessionId` eksplisit; tidak ada operasi
  "cabut semua" tanpa filter `user_id`.
- **Cookie tetap tiga.** Tabel yang satu tidak berarti cookie yang satu.

## Rujukan

3.1.2.1 (session & audiens); 3.1.2.5 (MFA); 9.3 (`sessions`);
`docs/contracts/r0/01-erd-fisik-r0.md` §4.3; `03-kontrak-trpc.md` §2.1;
DEF-02 di `07-doc-defects.md`.
