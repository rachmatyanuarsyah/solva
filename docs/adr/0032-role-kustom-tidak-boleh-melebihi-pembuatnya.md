# ADR-0032: Role kustom tidak boleh melebihi role pembuatnya

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0032

## Status
**Diterima (2026-12-13).** Disahkan Principal Architect pada N01 (R0-02). Lima batas ditegakkan `role_permissions_platform_guard` di migration `0001_tenancy_core.sql` (R0-06, PR #31).

## Konteks

3.1.2.3 menyebut "role kustom boleh dibuat dari permission yang tersedia", tetapi tidak menetapkan apakah role kustom boleh memuat permission yang **tidak** dimiliki pembuatnya. Tanpa keputusan, `Tenant Admin` dapat membuat role berisi `payment.recordReceipt` lalu menetapkannya ke dirinya sendiri — eskalasi privilege dalam satu langkah, tanpa melanggar satu aturan tertulis pun.

Ini DEF-14 di `docs/contracts/r0/07-doc-defects.md`.

## Keputusan

**Role kustom tidak boleh melebihi role pembuatnya.** Lima batas yang mengikat:

### 1. Dua titik penegakan

| Titik | Aturan |
|---|---|
| **Buat/ubah role** | Himpunan `(permission_key, scope)` yang dimasukkan ⊆ himpunan milik pembuat |
| **Tetapkan role** | Pembuat tidak bisa menetapkan role yang melebihi dirinya |

Menegakkan hanya di satu titik tidak cukup: role yang sah saat dibuat menjadi jalan eskalasi bila ditetapkan oleh orang yang lebih lemah.

### 2. Dibandingkan pada pasangan `(permission_key, scope)`, bukan key saja

`payment.recordReceipt` pada scope `COMPANY` bukan hal yang sama dengan pada scope `TENANT`. Membandingkan key saja akan meloloskan eskalasi dari `COMPANY` ke `TENANT` — persis eskalasi yang ingin dicegah.

### 3. `OWNER` dikecualikan hanya untuk tenant-nya sendiri

`OWNER` tidak dibatasi oleh aturan ini di dalam tenant-nya (ia memang pemegang seluruh permission). Pengecualian ini **tidak** berlaku untuk konteks platform: `OWNER` tenant tidak boleh membuat role platform.

### 4. Tidak ada kaskade surut

Pencabutan permission pembuat **tidak** mencabut permission role yang sudah dibuatnya. Ini dinyatakan eksplisit supaya tidak menjadi bug: kaskade surut akan membuat pencabutan satu permission menghapus akses yang secara operasional masih dibutuhkan, dan tidak ada cara memulihkannya tanpa audit manual.

Konsekuensi yang diterima: role yang dibuat saat pembuat masih kuat tetap kuat setelah pembuat dilemahkan. Mitigasi: setiap perubahan `role_permissions` masuk `audit_logs` dengan `actor_id`, sehingga role yang "lebih kuat dari pembuatnya saat ini" bisa ditemukan lewat query audit.

### 5. Role `is_system`/`is_template` tidak bisa diubah permission-nya oleh non-`OWNER`

Role template adalah bagian kontrak (10 template role tenant). Mengubahnya mengubah arti role untuk seluruh tenant.

## Alternatif yang ditolak

- **Hanya menegakkan saat pembuatan role.** Role sah yang dibuat `OWNER` lalu ditetapkan oleh `Tenant Admin` ke dirinya sendiri = eskalasi. Ditolak.
- **Membandingkan key saja.** Meloloskan eskalasi scope. Ditolak.
- **Kaskade surut.** Menghapus akses operasional tanpa jalur pemulihan. Ditolak.
- **Tidak menegakkan apa pun, andalkan review manusia.** Review tidak berjalan pada setiap `INSERT`. Ditolak.

## Konsekuensi

- Setiap `role.create`/`role.update`/`role.assign` membaca permission efektif pembuat — satu query tambahan per operasi. Operasi ini jarang (bukan jalur panas), jadi biayanya tidak terukur.
- Uji wajib: P-09, P-10, P-11 di `docs/contracts/r0/05-matriks-permission.md` §7.
- Penegakan ada di lapisan aplikasi (R0-10), bukan RLS: aturan ini membandingkan dua himpunan permission, yang tidak bisa dinyatakan sebagai policy baris.

## Rujukan

3.1.2.3 (role kustom); 10.5 (peran per procedure); FR-020;
`docs/contracts/r0/05-matriks-permission.md` §7; DEF-14 di `07-doc-defects.md`.
