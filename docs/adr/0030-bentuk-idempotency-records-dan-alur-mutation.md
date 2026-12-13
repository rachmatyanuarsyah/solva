# ADR-0030: Bentuk `idempotency_records` dan alur idempotensi mutation

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0030

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02). Bentuk `idempotency_records` sudah ada di migration `0001_tenancy_core.sql` (R0-06, PR #31); alur `ON CONFLICT` + `FOR UPDATE` menjadi kontrak R0-14.

## Konteks

10.4 mewajibkan `idempotencyKey` untuk mutation yang menyentuh uang, stok,
jurnal, dan status dokumen. Dokumen tidak menetapkan: bentuk record, cara
deteksi konflik, berapa lama disimpan, dan bagaimana menangani dua request
paralel dengan key sama.

Tanpa keputusan ini, setiap modul akan menemukan sendiri caranya — dan modul
pertama yang salah akan menggandakan pembayaran.

## Keputusan

### 1. Bentuk record

```sql
idempotency_records(
  id uuid PK,
  tenant_id uuid NOT NULL,
  company_id uuid NULL,
  operation text NOT NULL,            -- 'payment.recordReceipt'
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,         -- SHA-256 payload kanonis
  status text NOT NULL,               -- IN_PROGRESS | COMPLETED | FAILED
  response_status smallint NULL,
  response_body jsonb NULL,
  resource_type text NULL,
  resource_id uuid NULL,
  locked_until timestamptz NULL,
  expires_at timestamptz NOT NULL,
  created_at, updated_at,
  UNIQUE (tenant_id, operation, idempotency_key)
)
```

**Kunci unik adalah `(tenant_id, operation, idempotency_key)`** — bukan
`idempotency_key` saja. Dua tenant boleh memakai UUID yang sama; dua operasi
berbeda pada tenant yang sama juga boleh.

**Kunci idempotensi bersifat tenant-wide, bukan company-scoped.** `company_id`
ada di record sebagai atribut (untuk audit dan untuk memeriksa bahwa retry
menyasar company yang sama), tetapi **tidak** menjadi bagian kunci unik. Ini
disengaja: satu `idempotencyKey` yang sama dipakai ulang pada dua company dalam
tenant yang sama akan ditolak `IDEMPOTENCY_CONFLICT`, bukan diterima sebagai dua
operasi berbeda. Alasannya: klien yang mengirim ulang request setelah gagal
jaringan tidak selalu tahu company mana yang sudah terlanjur diproses, dan
menerima dua operasi untuk satu key adalah kegagalan yang lebih mahal daripada
menolak retry yang sah (klien cukup memakai key baru).

Bila kelak ada operasi yang memang sah berulang lintas company dengan key sama,
kunci harus diperluas menjadi `(tenant_id, company_id, operation, idempotency_key)`
— dan itu perubahan kontrak yang butuh ADR baru, bukan penafsiran ulang ADR ini.

### 2. Alur

```
BEGIN;
  INSERT ... ON CONFLICT (tenant_id, operation, idempotency_key) DO NOTHING RETURNING id;

  -- tidak ada baris → key sudah ada
  SELECT ... FOR UPDATE;
    request_hash beda        → ROLLBACK, IDEMPOTENCY_CONFLICT
    status = 'COMPLETED'     → ROLLBACK, kembalikan response_body asli
    status = 'IN_PROGRESS'   → tunggu locked_until; habis → CONCURRENCY_RETRY_EXHAUSTED
    status = 'FAILED'        → boleh dicoba ulang

  -- jalankan service
  UPDATE ... SET status='COMPLETED', response_status=..., response_body=..., resource_id=...;
COMMIT;
```

`SELECT ... FOR UPDATE` adalah yang membuat dua request paralel dengan key sama
berbaris, bukan berlomba.

### 3. `request_hash` kanonis

SHA-256 dari JSON dengan: key diurutkan, `undefined` dibuang, angka diformat
dengan skala tetap (uang 4 desimal, qty 6 desimal).

Tanpa kanonikalisasi, `{"a":1,"b":2}` dan `{"b":2,"a":1}` menghasilkan hash
berbeda, dan retry yang sah dianggap `IDEMPOTENCY_CONFLICT` palsu.

### 4. TTL

- Default **24 jam**.
- **30 hari** untuk operasi yang efeknya tidak boleh berulang selamanya
  (provisioning tenant).
- Setelah `expires_at`, job pembersihan menghapus record; key yang sama setelah
  itu dianggap baru.

## Alternatif yang ditolak

- **Unik pada `idempotency_key` saja.** Dua tenant bertabrakan; satu tenant bisa
  memblokir tenant lain dengan menebak UUID.
- **Tanpa `request_hash`.** Key yang dipakai ulang dengan payload berbeda akan
  mengembalikan respons lama — klien mengira operasi barunya berhasil padahal
  tidak pernah dijalankan. Ini kegagalan senyap yang paling berbahaya.
- **Tanpa `SELECT ... FOR UPDATE`.** Dua request paralel sama-sama melihat
  "belum ada", sama-sama menjalankan service, dan efeknya terjadi dua kali.
- **Menyimpan record selamanya.** Tabel tumbuh tanpa batas; pada 300 order/hari
  dengan 3 mutation ber-idempotency, itu ~330 ribu baris/tahun.
- **Idempotensi di memori (Redis) saja.** Hilang saat restart; retry setelah
  deploy akan menggandakan efek.

## Konsekuensi

- **Setiap mutation ber-idempotency menulis satu baris tambahan** dalam
  transaksi yang sama. Biaya: satu insert + satu update per mutation.
- **`IDEMPOTENCY_CONFLICT` adalah 409 yang tidak boleh di-retry** dengan key
  sama. Klien harus memakai key baru bila memang operasi baru.
- **`FAILED` boleh dicoba ulang** dengan key sama — kegagalan yang tidak
  menghasilkan efek samping aman diulang.
- **Provisioning memakai TTL 30 hari**, bukan 24 jam: efeknya membuat tenant,
  dan itu tidak boleh berulang setelah seminggu.
- **Job pembersihan wajib ada** (R0-14), dengan index `(expires_at)`.

## Rujukan

10.4 (idempotency); 7.7.2 (at-least-once); `docs/contracts/r0/03-kontrak-trpc.md` §6;
`01-erd-fisik-r0.md` §4.5; DEF-08 di `07-doc-defects.md`.
