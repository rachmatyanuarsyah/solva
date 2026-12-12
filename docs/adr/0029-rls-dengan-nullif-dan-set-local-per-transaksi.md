# ADR-0029: RLS dengan `nullif(current_setting(...), '')` dan `SET LOCAL` per transaksi

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0029

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02). Pola `nullif(current_setting(...), '')` dan `SET LOCAL` per transaksi sudah diimplementasikan `packages/db/src/tenant-context.ts` (R0-08, PR #33) dan diverifikasi 11 tes isolasi.

## Konteks

7.6 mewajibkan RLS sebagai defense-in-depth dan konteks di-set per transaksi
dengan `SET LOCAL`. ADR-008 sudah menetapkan tenancy `tenant → company` dengan
composite FK dan RLS. Yang belum ditetapkan: **bentuk konkret policy** dan
**arti `app.company_id` NULL**.

Saat memverifikasi kontrak R0-01 di PostgreSQL 15.20, pola yang tampak wajar
ternyata gagal:

```sql
USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
```

Setelah `SET LOCAL` berakhir (transaksi selesai, connection kembali ke pool),
`current_setting('app.tenant_id', true)` mengembalikan **string kosong**, bukan
NULL. Cast `''::uuid` melempar:

```
ERROR: invalid input syntax for type uuid: ""
```

Ini bukan kebocoran data — tetapi juga bukan perilaku yang bisa diterima.
Setiap query yang lupa membungkus transaksi menghasilkan error 500. Developer
yang menemui itu akan cenderung menghapus policy, dan isolasi hilang.

## Keputusan

**Dua bagian, keduanya wajib.**

### 1. Bentuk policy: `nullif` wajib

```sql
ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;

CREATE POLICY companies_tenant_isolation ON companies
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
```

Untuk tabel company-scoped, filter company hanya aktif bila konteks company di-set:

```sql
CREATE POLICY storefronts_scope ON storefronts
  USING (
    tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid
    AND (
      coalesce(nullif(current_setting('app.company_id', true), ''), '') = ''
      OR company_id = nullif(current_setting('app.company_id', true), '')::uuid
    )
  )
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
```

**Pola tanpa `nullif` ditolak di review.** Ini bukan preferensi gaya.

### 2. Arti `app.company_id` NULL: "semua company dalam tenant"

- `app.company_id` **di-set** → policy memfilter ke company itu.
- `app.company_id` **NULL/kosong** → policy hanya memfilter tenant (semua company
  dalam tenant terlihat).

Konsekuensi yang mengikat: **`companyProcedure` wajib selalu men-set
`app.company_id`.** Procedure yang lupa men-set akan membaca seluruh tenant.
Mitigasi: test T-15 + guard di lapisan repository (setiap query company-scoped
memeriksa bahwa `app.company_id` terisi).

### 3. `SET LOCAL` di dalam transaksi, bukan di pool

```ts
await db.transaction(async (tx) => {
  await tx.execute(sql`SET LOCAL app.tenant_id = ${tenantId}`);
  await tx.execute(sql`SET LOCAL app.company_id = ${companyId ?? ''}`);
  await tx.execute(sql`SET LOCAL app.actor_id = ${actorId}`);
  await tx.execute(sql`SET LOCAL app.audience = ${audience}`);
  return handler(tx);
});
```

`SET LOCAL` berakhir saat transaksi selesai — itulah yang mencegah kebocoran
konteks antar-request pada connection pool yang dipakai ulang.

## Alternatif yang ditolak

- **`current_setting(...)::uuid` tanpa `nullif`.** Terbukti error setelah
  `SET LOCAL` berakhir. Ditolak berdasarkan uji, bukan opini.
- **`SET` (session-level) alih-alih `SET LOCAL`.** Konteks menempel pada
  connection dan bocor ke request berikutnya yang memakai connection itu. Ini
  kebocoran lintas tenant yang nyata, bukan teoretis.
- **`app.company_id` NULL = "tolak semua".** Lebih aman, tetapi mematikan
  agregasi tenant-level (dashboard 3.1.1.3) dan memaksa procedure khusus untuk
  setiap laporan lintas company. Biaya itu tidak sepadan bila guard repository
  ada.
- **Hanya RLS, tanpa pemeriksaan membership di aplikasi.** RLS memfilter baris,
  bukan hak. User dengan `app.tenant_id` benar tetapi tanpa `company_memberships`
  akan lolos policy. Isolasi company **tidak** bisa diserahkan ke RLS saja.
- **Hanya pemeriksaan aplikasi, tanpa RLS.** Satu query yang lupa filter = satu
  kebocoran. RLS adalah lapisan yang tidak bisa dilupakan oleh developer.

## Konsekuensi

- **Fail-closed:** konteks kosong → 0 baris, bukan error. Terverifikasi 6/6 uji
  sebagai role non-superuser.
- **Uji RLS wajib memakai role non-superuser.** Superuser melewati RLS; uji
  dengan superuser tidak membuktikan apa pun. R0-17 wajib memakai `app_rw`.
- **`FORCE ROW LEVEL SECURITY` wajib** agar pemilik tabel juga tunduk pada policy.
- **Dua lapisan wajib diuji terpisah:** RLS (baris) dan membership (hak).
  Menguji keduanya sekaligus menyembunyikan mana yang gagal.
- **Biaya:** setiap query harus berada dalam transaksi ber-`SET LOCAL`. Ini
  menambah satu round-trip per request. Pada 7 req/detik (NFR), biaya itu tidak
  terukur; pada skala jauh lebih besar, `SET LOCAL` bisa digabung ke dalam
  transaksi yang sudah ada.

## Rujukan

7.6 (isolasi); ADR-008 (tenancy + RLS); 3.1.2.2 (resolusi konteks);
`docs/contracts/r0/01-erd-fisik-r0.md` §7; `08-verifikasi.md` §6;
DEF-03 di `07-doc-defects.md`.
