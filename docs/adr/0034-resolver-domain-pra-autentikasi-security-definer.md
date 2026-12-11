# ADR-0034: Resolver domain pra-autentikasi memakai `SECURITY DEFINER`

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0034

## Status
Diusulkan (2026-12-11). Menunggu persetujuan Backend Architect + Owner (area isolasi tenant).

## Konteks

`storefront_domains` memetakan host → `(tenant_id, company_id, storefront_id)`. Resolver ini berjalan **sebelum** autentikasi: ia justru yang menentukan tenant mana yang dimaksud oleh request.

Tetapi `storefront_domains` punya `tenant_id`, jadi RLS aktif di atasnya (ADR-0029). Dengan RLS fail-closed, resolver yang berjalan tanpa `app.tenant_id` akan melihat **0 baris** — termasuk baris yang seharusnya ia temukan. Jalan buntu: resolver butuh data yang hanya bisa dibaca setelah resolver berjalan.

Ini B3 di review Backend Architect 2026-12-11.

## Keputusan

**Fungsi `SECURITY DEFINER` khusus**, `resolve_storefront_by_host(p_host text)`, yang membuka **tepat satu query** dan menutup sisanya.

```sql
CREATE OR REPLACE FUNCTION resolve_storefront_by_host(p_host text)
RETURNS TABLE (tenant_id uuid, company_id uuid, storefront_id uuid, status text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT d.tenant_id, d.company_id, d.storefront_id, d.status
    FROM storefront_domains d
    JOIN storefronts s ON s.tenant_id = d.tenant_id AND s.company_id = d.company_id AND s.id = d.storefront_id
    JOIN companies c   ON c.tenant_id = d.tenant_id AND c.id = d.company_id
    JOIN tenants t     ON t.id = d.tenant_id
   WHERE d.domain = lower(p_host)
     AND d.status = 'ACTIVE' AND s.status = 'ACTIVE' AND c.status = 'ACTIVE' AND t.status = 'ACTIVE';
$$;

REVOKE ALL ON FUNCTION resolve_storefront_by_host(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_storefront_by_host(text) TO app_rw;
```

### Lima batas yang membuat ini aman

1. **Hanya empat kolom** — tidak pernah `SELECT *`. Tidak ada `settings`, tidak ada `verification_token`.
2. **Hanya baris `ACTIVE`** di keempat tabel. Domain yang belum terverifikasi, storefront nonaktif, company nonaktif, atau tenant ditangguhkan tidak pernah ter-resolve.
3. **`SET search_path = pg_catalog, public`** — wajib untuk `SECURITY DEFINER`. Tanpa ini, pemanggil bisa menaruh fungsi/skema bernama sama lebih dulu di `search_path` dan mengeksekusi kode mereka dengan hak pemilik fungsi.
4. **`EXECUTE` hanya untuk `app_rw`; `PUBLIC` dicabut.** Default PostgreSQL memberi `EXECUTE` ke `PUBLIC` — itu harus dicabut eksplisit.
5. **Tidak menerima parameter selain `host`.** Tidak ada `tenant_id` yang bisa dipakai untuk membaca tenant lain; satu-satunya masukan adalah host yang dicari.

### RLS tetap aktif pada tabelnya

Pengecualiannya adalah **fungsi ini**, bukan tabelnya. Semua jalur lain — console admin, verifikasi domain harian, job pembersihan — tetap tunduk pada RLS `storefront_domains`.

## Alternatif yang ditolak

| Alternatif | Alasan ditolak |
|---|---|
| **Kecualikan `storefront_domains` dari RLS** | Membuka seluruh registry domain (termasuk `verification_token`, status verifikasi, seluruh tenant) ke setiap koneksi aplikasi. Satu query yang lupa `WHERE` = kebocoran lintas tenant. |
| **Role database terpisah dengan `BYPASSRLS`** | Menambah satu jalur koneksi kedua yang harus di-audit, di-rotasi, dan dipastikan tidak pernah dipakai jalur lain. Biaya operasionalnya nyata; manfaatnya tidak lebih dari `SECURITY DEFINER`. |
| **Resolver di lapisan aplikasi dengan koneksi superuser** | Superuser melewati RLS sepenuhnya — jauh lebih luas dari yang dibutuhkan. |
| **Menyimpan peta host→tenant di cache (Redis) saja** | Cache hilang saat restart; resolver harus tetap punya jalur database. Cache boleh ditambahkan di atas fungsi ini, bukan menggantikannya. |

## Konsekuensi

- Satu fungsi `SECURITY DEFINER` harus ada di migration `0001` dan diverifikasi schema lint (R0-07): `prosecdef = true`, `proconfig` memuat `search_path`, dan `EXECUTE` tidak diberikan ke `PUBLIC`.
- Uji: S-06 (host tenant lain → 0 baris), S-07 (host `ACTIVE` → 1 baris, empat kolom).
- Fungsi ini adalah satu-satunya `SECURITY DEFINER` di R0. Setiap penambahan berikutnya wajib lewat ADR.

## Rujukan

7.6 (isolasi); ADR-0029 (RLS + `nullif`); 3.1.2.2 (resolusi konteks);
`docs/contracts/r0/01-erd-fisik-r0.md` §7.3; `09-sql-mentah-migration-0001.md` §5.
