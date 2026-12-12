# ADR-0034: Resolver domain pra-autentikasi memakai `SECURITY DEFINER`

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0034

## Status

**Diterima (2026-12-12).** Disetujui Owner (area isolasi tenant) sebagai penutup Issue #35.

Amandemen 2026-12-12 menetapkan bahwa pola `NOLOGIN BYPASSRLS` sebagai **owner fungsi** `SECURITY DEFINER` **sesuai** maksud ADR ini — lihat §"Dua makna `BYPASSRLS`". Migration `0001_tenancy_core.sql` (R0-06, PR #31) sudah mengimplementasikan pola ini; ADR ini disahkan agar implementasi tersebut sah secara tata kelola, bukan sekadar temuan saat coding.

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

### Dua makna `BYPASSRLS` — yang ditolak vs yang diterima

ADR ini menolak **role koneksi** ber-`BYPASSRLS`. Ia **menerima** **role owner fungsi** `NOLOGIN BYPASSRLS`. Keduanya memakai atribut PostgreSQL yang sama, tetapi merupakan dua benda yang berbeda secara operasional.

| | **Role koneksi `BYPASSRLS` — DITOLAK** | **Role owner fungsi `NOLOGIN BYPASSRLS` — DITERIMA** |
|---|---|---|
| Siapa yang memakainya | aplikasi, lewat connection string | tidak ada; tidak bisa login |
| `rolcanlogin` | `true` | **`false`** |
| Punya password | ya | tidak |
| Punya connection string | ya | tidak |
| Bisa dipakai `SET ROLE` | ya, oleh siapa pun yang di-`GRANT` | **tidak boleh** (lihat syarat mengikat) |
| Cakupan `BYPASSRLS` | **seluruh tabel** yang disentuh koneksi itu, sepanjang hidup koneksi | hanya query di dalam satu fungsi, dengan `search_path` dipaku |
| Yang harus diaudit | jalur koneksi kedua: rotasi password, pemakaian, kebocoran | satu baris di `pg_roles` + satu baris di `pg_proc.proowner` |
| Alasan penolakan/penerimaan | menambah jalur koneksi yang bisa lupa diaudit; manfaatnya tidak lebih dari `SECURITY DEFINER` | bukan jalur koneksi, melainkan **properti kepemilikan satu fungsi** |

**Mengapa ini keharusan teknis, bukan pilihan gaya.** `SECURITY DEFINER` **tidak** melewati RLS: fungsi dieksekusi dengan hak pemiliknya, tetapi policy RLS tetap dievaluasi terhadap pemilik itu. `storefront_domains` ber-RLS `ENABLE` + `FORCE` (ADR-0029), sehingga owner fungsi **wajib** role yang melewati RLS. Alternatifnya hanya dua, dan keduanya lebih luas:

1. **superuser** sebagai owner fungsi — melewati RLS di **semua** tabel, jauh melebihi kebutuhan satu query empat kolom;
2. **mengecualikan `storefront_domains` dari RLS** — membuka seluruh registry domain ke setiap koneksi aplikasi.

`NOLOGIN BYPASSRLS` adalah pilihan paling sempit di antara ketiganya: `BYPASSRLS`-nya tidak pernah menjadi hak sebuah koneksi, hanya hak sebuah fungsi yang badannya sudah dibatasi oleh ADR ini.

### Lima batas yang membuat ini aman

1. **Hanya empat kolom** — tidak pernah `SELECT *`. Tidak ada `settings`, tidak ada `verification_token`.
2. **Hanya baris `ACTIVE`** di keempat tabel. Domain yang belum terverifikasi, storefront nonaktif, company nonaktif, atau tenant ditangguhkan tidak pernah ter-resolve.
3. **`SET search_path = pg_catalog, public`** — wajib untuk `SECURITY DEFINER`. Tanpa ini, pemanggil bisa menaruh fungsi/skema bernama sama lebih dulu di `search_path` dan mengeksekusi kode mereka dengan hak pemilik fungsi.
4. **`EXECUTE` hanya untuk `app_rw`; `PUBLIC` dicabut.** Default PostgreSQL memberi `EXECUTE` ke `PUBLIC` — itu harus dicabut eksplisit.
5. **Tidak menerima parameter selain `host`.** Tidak ada `tenant_id` yang bisa dipakai untuk membaca tenant lain; satu-satunya masukan adalah host yang dicari.

### Syarat mengikat atas role `solva_resolver`

Penerimaan pola ini bergantung pada tiga syarat berikut. Melanggarnya berarti keputusan ini tidak lagi berlaku dan wajib ADR baru.

1. **`solva_resolver` memiliki tepat satu fungsi** — `resolve_storefront_by_host(text)`. Tidak ada fungsi lain yang boleh di-`OWNER TO solva_resolver`.
2. **Setiap `SECURITY DEFINER` tambahan wajib lewat ADR baru.** Menambah fungsi `SECURITY DEFINER` kedua bukan perubahan implementasi, melainkan perubahan keputusan: ia menambah satu badan kode yang berjalan dengan hak melewati RLS.
3. **Tidak boleh ada `GRANT solva_resolver TO <role apa pun>`.** `GRANT` role membuat penerimanya bisa `SET ROLE solva_resolver`, dan itu mengubah role owner fungsi menjadi **jalur koneksi** — persis yang ditolak tabel di atas. Satu `GRANT` saja membatalkan seluruh alasan penerimaan pola ini.

### Assertion lint yang menegakkan syarat di atas

Didefinisikan di sini, **diimplementasikan di R0-07 / PR #32** (`packages/db/scripts/schema-lint.mjs`), dijalankan terhadap katalog PostgreSQL setelah migration 0001 diterapkan.

| ID | Gagal bila | Query inti | Menegakkan |
|---|---|---|---|
| **S1** | ada baris `pg_auth_members` dengan `roleid = 'solva_resolver'::regrole` | `SELECT 1 FROM pg_auth_members WHERE roleid = 'solva_resolver'::regrole` | syarat 3 — tidak ada role lain yang boleh `SET ROLE` menjadi resolver |
| **S2** | `solva_resolver` tidak `rolcanlogin = false` **atau** tidak `rolbypassrls = true`; **atau** `app_rw` `rolbypassrls = true` | `SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname IN ('solva_resolver','app_rw')` | tabel "ditolak vs diterima" — resolver bukan jalur koneksi, `app_rw` tidak boleh melewati RLS |

Catatan implementasi untuk R0-07:

- S1 memakai `pg_auth_members`, bukan `pg_roles`, karena `GRANT role TO role` tidak mengubah atribut apa pun di `pg_roles` — satu-satunya jejaknya adalah baris keanggotaan. `roleid` adalah role yang **diberikan**; `member` adalah yang menerima. Yang dilarang adalah `roleid = solva_resolver`.
- S2 harus gagal juga bila salah satu role **tidak ada** — role yang hilang bukan role yang patuh. Jangan menulis `WHERE rolname IN (...)` lalu menghitung baris tanpa membandingkan jumlahnya dengan 2.
- Keduanya adalah aturan **gagal-tertutup**: exit 1, bukan peringatan.

### RLS tetap aktif pada tabelnya

Pengecualiannya adalah **fungsi ini**, bukan tabelnya. Semua jalur lain — console admin, verifikasi domain harian, job pembersihan — tetap tunduk pada RLS `storefront_domains`.

## Alternatif yang ditolak

| Alternatif | Alasan ditolak |
|---|---|
| **Kecualikan `storefront_domains` dari RLS** | Membuka seluruh registry domain (termasuk `verification_token`, status verifikasi, seluruh tenant) ke setiap koneksi aplikasi. Satu query yang lupa `WHERE` = kebocoran lintas tenant. |
| **Role database terpisah dengan `BYPASSRLS` sebagai role koneksi** | Menambah satu jalur koneksi kedua yang harus di-audit, di-rotasi, dan dipastikan tidak pernah dipakai jalur lain. Biaya operasionalnya nyata; manfaatnya tidak lebih dari `SECURITY DEFINER`. **Yang ditolak adalah role yang bisa login** — lihat §"Dua makna `BYPASSRLS`". |
| **Resolver di lapisan aplikasi dengan koneksi superuser** | Superuser melewati RLS sepenuhnya — jauh lebih luas dari yang dibutuhkan. |
| **Menyimpan peta host→tenant di cache (Redis) saja** | Cache hilang saat restart; resolver harus tetap punya jalur database. Cache boleh ditambahkan di atas fungsi ini, bukan menggantikannya. |

## Konsekuensi

- Satu fungsi `SECURITY DEFINER` harus ada di migration `0001` dan diverifikasi schema lint (R0-07): `prosecdef = true`, `proconfig` memuat `search_path`, dan `EXECUTE` tidak diberikan ke `PUBLIC`.
- Fungsi dimiliki role `solva_resolver` (`NOLOGIN BYPASSRLS`), dengan `GRANT USAGE ON SCHEMA public` dan `GRANT SELECT` pada empat tabel yang dibacanya. Tanpa `SELECT`, resolver gagal `permission denied` — bukan 0 baris, dan kegagalan itu akan menyamar sebagai bug aplikasi.
- Schema lint (R0-07) menegakkan **S1** dan **S2** di atas, sehingga `GRANT solva_resolver TO …`, `LOGIN` pada resolver, atau `BYPASSRLS` pada `app_rw` menggagalkan CI, bukan hanya review.
- Uji: S-06 (host tenant lain → 0 baris), S-07 (host `ACTIVE` → 1 baris, empat kolom).
- Fungsi ini adalah satu-satunya `SECURITY DEFINER` di R0. Setiap penambahan berikutnya wajib lewat ADR.

## Rujukan

7.6 (isolasi); ADR-0029 (RLS + `nullif`); 3.1.2.2 (resolusi konteks);
`docs/contracts/r0/01-erd-fisik-r0.md` §7.3; `09-sql-mentah-migration-0001.md` §5;
Issue #35 (pola `NOLOGIN BYPASSRLS` sebagai owner fungsi).
