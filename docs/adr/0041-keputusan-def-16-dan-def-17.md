# ADR-0041: Keputusan DEF-16 (template Production Manager di R0) dan DEF-17 (cakupan `audit.read` untuk Finance)

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0041

## Status

**Diterima (2026-12-15).** Ditetapkan oleh Owner (bandarkaos.jakarta) melalui instruksi langsung pada 2026-12-15, menutup dua butir dari enam DEF yang masih berstatus "Butuh keputusan PM/Owner" di `07-doc-defects.md`.

> Catatan tanggal: 2026-12-15 adalah tanggal keputusan dicatat, selaras dengan tanggal laporan status R0 v5 dan dokumen tanda tangan R0-18. Bila Owner menghendaki tanggal lain sebagai tanggal keputusan resmi, ADR ini diamandemen — bukan diedit diam-diam.

**Berlaku setelah PR yang memuat ADR ini disetujui dan di-merge ke `main`.** Sebelum itu, ADR ini berstatus usulan yang sudah disetujui Owner tetapi belum menjadi bagian dari register normatif.

## Konteks

`docs/contracts/r0/07-doc-defects.md` mencatat 17 temuan. Enam di antaranya dirutekan ke PM/Owner: DEF-01, DEF-04, DEF-09, DEF-12, DEF-16, DEF-17. Dua di antaranya — DEF-16 dan DEF-17 — adalah **blocker R0-10** (RBAC & scope) menurut dokumen itu sendiri:

> **Blocker R0-10:** DEF-16, DEF-17.

Keduanya sudah **diterapkan di kode** sebelum keputusan resminya dicatat:

| Bukti | Lokasi |
|---|---|
| Komentar "DEF-16 (DITERIMA SPM)" | `scripts/gen-permission-catalog.mjs:46`, `:295` |
| Komentar "DEF-17 (DITERIMA SPM)" | `scripts/gen-permission-catalog.mjs:281` |
| Template `PRODUCTION_MANAGER` ada di katalog | `packages/domain/src/rbac/catalog.generated.ts:1211` |
| Finance memegang `audit.read` scope `COMPANY` | `packages/domain/src/rbac/catalog.generated.ts:1047` |
| Uji DEF-16 | `packages/domain/tests/unit/enforcement.test.mjs:69` |
| Uji DEF-17 | `packages/domain/tests/unit/enforcement.test.mjs:61` |

Masalahnya bukan implementasi, melainkan **ketertelusuran**: keputusan itu hanya hidup sebagai komentar kode dan sebagai baris "Kontrak:" di tabel DEF. Tidak ada ADR yang bisa dirujuk saat enam bulan kemudian ada yang bertanya "atas dasar apa Production Manager ada di R0?" atau "mengapa Finance boleh membaca audit?". ADR ini menutup celah itu.

## Keputusan

### 1. DEF-16 — template `Production Manager` dibuat di R0, kemampuannya ditahan sampai R5

**Keputusan:** template role `Production Manager` **tetap ada di R0** sebagai salah satu dari 10 template role tenant. Permission `manufacturing.*` yang dimilikinya **tidak aktif** karena modul `manufacturing` berstatus `DISABLED` dengan `availableFrom: 'R5'`.

**Dasar:**
- `05-matriks-permission.md` §3.1 mendaftar 10 template role tenant, dan `Production Manager [R5]` adalah nomor 7 dengan scope maksimum `COMPANY`.
- `packages/domain/src/registry/modules.ts:147-151` menetapkan `manufacturing` → `scope: 'COMPANY'`, `defaultState: 'DISABLED'`, `availableFrom: 'R5'`.
- Menunda template sampai R5 berarti R0-10 harus membangun mekanisme "template yang belum ada" — kompleksitas yang tidak dibayar apa pun, karena role tanpa modul aktif tidak bisa dipakai.
- Menghapus template dari R0 berarti katalog role R0 berbeda dari kontrak §3.1, dan perbedaan itu harus dijelaskan di setiap review berikutnya.

**Konsekuensi yang diterima:**
- R0 membuat role yang **belum bisa dipakai**. Ini disengaja: role ada, kemampuannya mati.
- Setiap procedure `manufacturing.*` wajib menolak dengan `MODULE_DISABLED` selama modul `manufacturing` `DISABLED`. Penolakan itu **bukan** tanggung jawab RBAC — RBAC tetap memberi grant; yang menolak adalah lapisan modul.
- Saat R5 tiba, mengaktifkan modul `manufacturing` cukup mengubah `module_settings.state`; **tidak ada migrasi role** yang diperlukan. Itulah keuntungan utama keputusan ini.
- Uji `enforcement.test.mjs:69` mengunci bentuk ini: template harus ada, dan permission `manufacturing.*` harus tertahan modul `DISABLED`.

### 2. DEF-17 — Finance mendapat `audit.read` pada scope `COMPANY`, bukan `TENANT`

**Keputusan:** role `Finance` memegang permission `audit.read` dengan scope **`COMPANY`**. Role `Read-only Auditor` tetap memegang `audit.read` pada scope **`TENANT`**. Finance **tidak** mendapat akses audit tenant-level.

**Dasar:**
- `05-matriks-permission.md` §3.1 menetapkan scope maksimum Finance = `COMPANY`. Memberi `audit.read` pada `TENANT` akan melanggar batas itu.
- Finance adalah peran yang paling membutuhkan jejak audit — approval pembayaran, jurnal, periode — tetapi kebutuhannya berhenti di batas company-nya sendiri.
- `05-matriks-permission.md:257` mencatat `audit.read` sebagai `T | T | C | — | — | — | — | — | — | T` (Owner `T`, Tenant Admin `T`, Finance `C`, Auditor `T`). Kode sudah sesuai baris ini.
- `packages/domain/src/rbac/catalog.generated.ts:1047` memberi Finance `{ permissionKey: 'audit.read', scope: 'COMPANY' }`.

**Konsekuensi yang diterima:**
- Finance dapat menelusuri approval pembayaran di company-nya tanpa melihat aktivitas tenant lain. Ini menutup masalah operasional nyata: tanpa akses ini, Finance tidak bisa mempertanggungjawabkan approval-nya sendiri.
- Audit lintas company dalam satu tenant tetap hanya milik Owner, Tenant Administrator, dan Read-only Auditor.
- Uji `enforcement.test.mjs:61` mengunci bentuk ini: Finance harus punya `audit.read`, dan scope-nya harus `COMPANY` — bukan `TENANT`.

## Alternatif yang ditolak

### DEF-16

- **Tunda template `Production Manager` sampai R5.** Ditolak: katalog role R0 akan berbeda dari kontrak §3.1, dan R0-10 harus membangun mekanisme template bersyarat yang tidak dipakai siapa pun sampai R5.
- **Buat template tanpa permission `manufacturing.*` sama sekali.** Ditolak: saat R5 tiba, template harus dimigrasikan untuk menambah permission — persis pekerjaan yang ingin dihindari. Selain itu, role tanpa permission apa pun tidak bisa dibedakan dari role yang rusak.
- **Aktifkan modul `manufacturing` di R0.** Ditolak: `17.1` menempatkan manufacturing di R5; mengaktifkannya di R0 berarti mengirim modul yang belum dibangun.

### DEF-17

- **Tolak `audit.read` untuk Finance.** Ditolak: Finance tidak bisa menelusuri approval-nya sendiri. Itu bukan sekadar ketidaknyamanan — jejak approval adalah bukti kepatuhan.
- **Beri Finance `audit.read` pada scope `TENANT`.** Ditolak: melanggar scope maksimum Finance (`COMPANY`) di §3.1, dan membuka aktivitas company lain dalam tenant yang sama.
- **Buat permission baru `audit.read.company`.** Ditolak: menambah key ke katalog berarti menambah entri registry + ADR baru, padahal mekanisme scope yang ada (`COMPANY` vs `TENANT`) sudah menyatakan hal yang sama tanpa key tambahan.

## Dampak ke kode dan kontrak

| Berkas | Dampak | Status |
|---|---|---|
| `scripts/gen-permission-catalog.mjs` | Sudah menerapkan kedua keputusan (baris 46, 281, 295). Tidak perlu diubah. | **sesuai** |
| `packages/domain/src/rbac/catalog.generated.ts` | Sudah memuat `PRODUCTION_MANAGER` (baris 1211) dan `audit.read` Finance scope `COMPANY` (baris 1047). Tidak perlu diubah. | **sesuai** |
| `packages/domain/tests/unit/enforcement.test.mjs` | Sudah mengunci DEF-16 (baris 69) dan DEF-17 (baris 61). Tidak perlu diubah. | **sesuai** |
| `packages/domain/src/registry/modules.ts` | `manufacturing` sudah `DISABLED` / `availableFrom: 'R5'` (baris 147-151). Tidak perlu diubah. | **sesuai** |
| `docs/contracts/r0/05-matriks-permission.md` | Baris DEF-16 (441) dan DEF-17 (442) masih berlabel "Kontrak:" sebagai usulan. **Perlu ditandai TERTUTUP dengan rujukan ADR-0041.** Isi matriks §3.1 dan §3.2 **tidak berubah** — kode sudah sesuai matriks. | **perlu penandaan** |
| `docs/contracts/r0/07-doc-defects.md` | DEF-16 dan DEF-17 masih terhitung di "Butuh keputusan PM/Owner: 6". **Perlu dipindahkan ke kategori "Diputuskan" dengan rujukan ADR-0041.** | **perlu penandaan** |
| `docs/contracts/r0/06-checklist-dor.md` | §11.2 masih mencantumkan DEF-16/17 sebagai butuh keputusan. **Perlu penandaan.** | **perlu penandaan** |
| `docs/contracts/r0/11-kontrak-tidak-boleh-dilanggar.md` | Butir 81 masih mencantumkan DEF-16/17 sebagai keputusan terbuka. **Perlu penandaan.** | **perlu penandaan** |

**Tidak ada perubahan isi kontrak.** Matriks permission §3.1/§3.2 sudah menyatakan persis apa yang diputuskan di sini; yang kurang hanyalah catatan bahwa keputusan itu sudah diambil. Ini penerapan Aturan 0 `solva-contract-r0`: kode menyesuaikan kontrak, dan ADR mencatat keputusan — bukan kontrak diubah agar cocok dengan kode.

**Tidak ada perubahan skema, migrasi, RLS, atau trigger.** Kedua keputusan ini murni katalog permission dan registry modul, keduanya data seed/konstanta — bukan DDL.

## Yang masih terbuka setelah ADR ini

Empat DEF tetap menunggu keputusan PM/Owner: **DEF-01, DEF-04, DEF-09, DEF-12**. ADR ini tidak menyentuhnya.

## Rujukan

`docs/contracts/r0/07-doc-defects.md` (DEF-16, DEF-17) · `docs/contracts/r0/05-matriks-permission.md` §3.1, §3.2, baris 441-442 · `docs/contracts/r0/06-checklist-dor.md` §11.2 · `docs/contracts/r0/11-kontrak-tidak-boleh-dilanggar.md` butir 81 · `packages/domain/src/registry/modules.ts` · `packages/domain/src/rbac/catalog.generated.ts` · `scripts/gen-permission-catalog.mjs` · `packages/domain/tests/unit/enforcement.test.mjs` · Blueprint 3.1.2.3, 3.1.1.9, 10.5, 17.1
