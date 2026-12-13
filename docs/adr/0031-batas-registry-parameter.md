# ADR-0031: Batas registry parameter — definisi terpisah dari nilai, scope eksplisit, validasi data

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0031

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02). Tabel `config_parameter_definitions` dan `config_parameters` beserta trigger scope guard sudah ada di migration `0001_tenancy_core.sql` (R0-06, PR #31).

## Konteks

3.3 mendaftar parameter konfigurasi (checkout, payments, inventory, tax, dll.)
sebagai tabel dokumen. 9.3 mencantumkan `config_parameters`. Dokumen tidak
menetapkan:

1. Apakah definisi parameter (tipe, default, validasi) disimpan di tabel yang
   sama dengan nilainya.
2. Bagaimana mencegah parameter yang tidak terdaftar dikonfigurasi.
3. Bagaimana hierarki nilai (platform → tenant → company → storefront).
4. Apakah parameter bisa ditambah tanpa migration.

Tanpa batas ini, `config_parameters` menjadi tabel `key/value` bebas yang tidak
tervalidasi — dan setiap modul akan menulis key yang tidak dibaca siapa pun.

## Keputusan

### 1. Definisi dan nilai adalah dua tabel

```sql
config_parameter_definitions(
  parameter_key text UNIQUE,     -- 'checkout.guest.max_unpaid_orders'
  scope text,                    -- PLATFORM | TENANT | COMPANY | STOREFRONT
  value_type text,               -- BOOLEAN | INTEGER | DECIMAL | STRING | ENUM | JSON
  default_value jsonb,
  validation jsonb,              -- {min,max,enum,pattern,required}
  available_from text            -- 'R0','R1a',...
)

config_parameters(
  tenant_id, company_id NULL, storefront_id NULL,
  parameter_key text REFERENCES config_parameter_definitions(parameter_key),
  value jsonb, version bigint,
  UNIQUE (tenant_id, company_id, storefront_id, parameter_key) NULLS NOT DISTINCT
)
```

**`config_parameters.parameter_key` ber-FK ke definisi.** Parameter yang tidak
terdaftar **tidak bisa** dikonfigurasi — ditolak database, bukan hanya kode.

### 2. Scope menentukan nullability

| `definitions.scope` | `company_id` | `storefront_id` |
|---|---|---|
| `PLATFORM` | NULL | NULL |
| `TENANT` | NULL | NULL |
| `COMPANY` | **wajib** | NULL |
| `STOREFRONT` | **wajib** | **wajib** |

Ditegakkan trigger `config_parameters_scope_guard` (CHECK tidak boleh berisi
subquery).

### 3. Resolusi nilai: yang paling spesifik menang

```
storefront → company → tenant → default_value
```

Resolver mengembalikan nilai pertama yang ada, beserta `source`
(`STOREFRONT`/`COMPANY`/`TENANT`/`DEFAULT`) supaya UI bisa menampilkan asal nilai.

### 4. Validasi adalah data, bukan kode

`validation` jsonb berisi `{min,max,enum,pattern,required}`. `config.setParameter`
memvalidasi nilai terhadap definisi **sebelum** menulis. Gagal →
`VALIDATION_FAILED` dengan `fieldErrors`.

### 5. Menambah parameter = menambah baris definisi, bukan migration

Parameter baru ditambahkan sebagai seed/insert ke
`config_parameter_definitions`. **Tidak** menambah kolom, **tidak** mengubah
schema. Ini yang membuat registry bisa tumbuh tanpa migration.

**Batasnya:** parameter yang butuh perilaku baru (bukan sekadar nilai) tetap
butuh kode. Registry menyimpan konfigurasi, bukan logika.

## Alternatif yang ditolak

- **Satu tabel `config_parameters` tanpa definisi.** Setiap key bebas; tidak ada
  tipe, tidak ada validasi, tidak ada default. Ini yang membuat tabel konfigurasi
  menjadi tempat sampah.
- **Definisi di kode (konstanta TypeScript).** Menambah parameter butuh deploy.
  Untuk platform yang harus menyesuaikan perilaku per tenant tanpa deploy, itu
  terlalu kaku.
- **Definisi di file konfigurasi (YAML).** Sama: butuh deploy, dan tidak bisa
  divalidasi database.
- **Enum PostgreSQL untuk `value_type`.** Menambah tipe butuh `ALTER TYPE` yang
  mengunci tabel. `TEXT` + `CHECK` cukup.
- **Satu nilai per key tanpa hierarki.** Memaksa setiap company menyalin nilai
  tenant, dan perubahan tenant tidak menurun ke company.

## Konsekuensi

- **Dua tabel, dua jalur tulis.** Definisi ditulis oleh operator (seed); nilai
  ditulis oleh `config.setParameter`.
- **`NULLS NOT DISTINCT` wajib** pada unique `(tenant_id, company_id,
  storefront_id, parameter_key)` — tanpa itu, dua baris tenant-level dengan
  `company_id NULL` bisa masuk.
- **Resolver menambah satu query per pembacaan konfigurasi.** Dapat di-cache per
  request; pada R0 (20 user, 7 req/detik) cache belum sepadan.
- **Perubahan tidak berlaku surut:** transaksi berjalan memakai snapshot
  konfigurasi (3.1.1.7).
- **Risiko yang diterima:** definisi yang salah (mis. `min > max`) tidak
  terdeteksi database. Mitigasi: validasi definisi saat seed + test.

## Rujukan

3.3 (parameter); 3.1.1.7 (modul & konfigurasi); 9.3 (`config_parameters`);
`docs/contracts/r0/01-erd-fisik-r0.md` §4.4; `03-kontrak-trpc.md` §5.2;
DEF-04 di `07-doc-defects.md`.
