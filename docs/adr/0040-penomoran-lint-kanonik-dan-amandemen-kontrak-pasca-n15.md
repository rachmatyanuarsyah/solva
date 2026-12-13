# ADR-0040: Penomoran lint kanonik dan amandemen kontrak pasca-N15

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0040

## Status

**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 sebagai pemilik kontrak R0-01, menutup temuan N15 (API Tester) yang menyentuh kontrak. Berlaku setelah PR `docs(adr)` yang memuat ADR ini di-merge.

## Konteks

N15 mengembalikan lima temuan yang menyentuh kontrak, bukan kode:

1. **Tabrakan penomoran lint.** `06-checklist-dor.md` §5 memakai `L-1`…`L-9` untuk sembilan aturan schema lint. `packages/db/scripts/schema-lint.mjs` memakai ID yang sama untuk arti yang berbeda — misalnya `L-4` di kontrak berarti "FK tenant terpisah untuk `company_id` nullable", sedangkan di lint berarti "tidak ada kolom `quantity*` di `inventory_cost_balances`". Dua daftar dengan ID identik dan arti berbeda membuat "L-4 lulus" tidak bisa dijawab tanpa bertanya "L-4 yang mana".
2. **L-4 dan L-7 tidak punya penegak.** Keduanya aturan kontrak yang tidak diperiksa lint mana pun.
3. **INV-15 celah `MATCH SIMPLE`.** FK komposit dengan `company_id` nullable: bila `company_id IS NULL`, PostgreSQL tidak memeriksa FK sama sekali. Baris dengan `tenant_id` palsu + `company_id` NULL diterima.
4. **E-07 tanpa `CHECK`.** `04-kontrak-event.md` §7 menyatakan `recorded_at >= occurred_at`, tetapi tidak ada constraint yang menegakkannya.
5. **P-09/P-10/P-11 tidak ada di §6.** `05-matriks-permission.md` §7 menyebut ketiganya sebagai uji penegakan DEF-14, tetapi §6 hanya memuat P-01…P-08.

## Keputusan

### 1. `L-1`…`L-9` di `06-checklist-dor.md` §5 adalah kanonik

Daftar di kontrak menang. `packages/db/scripts/schema-lint.mjs` **wajib menyesuaikan** ID-nya agar cocok dengan kontrak — bukan sebaliknya. Ini penerapan Aturan 0 `solva-contract-r0`: kode menyesuaikan kontrak.

Perbaikan `schema-lint.mjs` dirutekan ke Senior Developer (retry_count=1), bukan ke Principal Architect. ADR ini hanya menetapkan penomoran; ia tidak mengubah kode.

### 2. L-4 dan L-7 mendapat penegak eksplisit

| ID | Penegak |
|---|---|
| L-4 | Lint memeriksa `pg_constraint` untuk setiap tabel ber-`company_id` nullable: wajib ada FK terpisah `tenant_id → tenants(id)`. |
| L-7 | Lint memeriksa setiap tabel company-scoped memiliki `UNIQUE (tenant_id, company_id, id)` — prasyarat agar FK komposit mungkin. |

Keduanya menjadi bagian dari job `db:lint` yang wajib gagal di CI (temuan N17-C; perbaikannya milik Senior Developer).

### 3. INV-15 ditutup dengan FK tenant terpisah

Untuk setiap tabel yang membawa `tenant_id` + `company_id` nullable (`module_settings`, `config_parameters`, `sessions`, `outbox_events`, `audit_logs`):

```sql
ALTER TABLE <t> ADD CONSTRAINT <t>_tenant_fk
  FOREIGN KEY (tenant_id) REFERENCES tenants(id);
```

FK komposit tetap ada; FK tenant di atas menutup celah saat `company_id` NULL. Aturan ini masuk ke `01-erd-fisik-r0.md` §5 dan `09-sql-mentah-migration-0001.md`.

### 4. E-07 ditegakkan dengan `CHECK`

```sql
ALTER TABLE outbox_events
  ADD CONSTRAINT outbox_events_recorded_after_occurred
  CHECK (recorded_at >= occurred_at);
```

`inbox_processed_events` mengikuti pola yang sama bila memiliki kedua kolom.

### 5. P-09/P-10/P-11 masuk §6 `05-matriks-permission.md`

Ketiganya dipindahkan dari §7 (yang hanya menyebutnya dalam prosa) ke tabel uji §6, sehingga R0-17 punya daftar uji lengkap P-01…P-11.

## Alternatif yang ditolak

- **Mengubah kontrak agar cocok dengan `schema-lint.mjs`.** Membalik sumber kebenaran; ID lint di kode adalah implementasi, bukan definisi. Ditolak.
- **Membiarkan L-4/L-7 sebagai "aturan dokumentasi".** Aturan tanpa penegak adalah niat, bukan kontrak. Ditolak.
- **Mengandalkan FK komposit saja untuk INV-15.** `MATCH SIMPLE` membuatnya tidak memeriksa apa pun saat `company_id` NULL — persis kasus yang ingin dicegah. Ditolak.

## Konsekuensi

- `schema-lint.mjs` harus diubah ID-nya; sampai itu terjadi, CI lint tidak boleh dinyatakan lulus untuk L-4/L-7.
- Migration `0001` bertambah constraint; perubahan aditif, tidak destruktif.
- `06-checklist-dor.md` §5, `01-erd-fisik-r0.md` §5, `04-kontrak-event.md` §7, `05-matriks-permission.md` §6, dan `09-sql-mentah-migration-0001.md` diamandemen dalam PR `docs(contracts)` terpisah — bukan di PR ini.

## Rujukan

`06-checklist-dor.md` §5; `01-erd-fisik-r0.md` §5, §9 (INV-15); `04-kontrak-event.md` §7 (E-07); `05-matriks-permission.md` §6–§7; `09-sql-mentah-migration-0001.md`; `packages/db/scripts/schema-lint.mjs`; temuan N15 dan N17-A/B/C.
