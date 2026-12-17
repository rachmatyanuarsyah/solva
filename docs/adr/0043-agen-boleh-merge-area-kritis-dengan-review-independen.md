# ADR-0043: Agen AI boleh merge area kritis dengan CI hijau dan review agen independen

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0043

## Status

**Diterima (2026-12-17).** Ditetapkan oleh pemilik produk (rachmatyanuarsyah) melalui instruksi langsung pada 2026-12-17. Mengubah sebagian guardrail [security.md](../security.md) 12.7 dan asumsi A-02 ([architecture.md](../architecture.md) 6.1). Berlaku setelah PR yang memuat ADR ini di-merge ke `main`.

## Konteks

[security.md](../security.md) 12.7 dan `AGENTS.md` §6 mewajibkan **review manusia** untuk enam area: migration/schema, auth/identity, isolasi tenant, posting inventory/costing, posting akuntansi/pajak, dan CI/CD/deployment. Branch protection `main` menegakkannya dengan `require_code_owner_reviews` dan satu approval.

Dalam praktik R0, aturan itu tidak berjalan sebagaimana tertulis: PR area kritis (mis. PR #69, migration `0005_created_by`) di-merge lewat hak admin tanpa review tercatat. Aturan tertulis dan praktik berbeda, sehingga agen berikutnya tidak dapat mengetahui mana yang berlaku.

Pemilik produk memutuskan memberi izin kepada agen AI untuk me-merge PR di enam area tersebut tanpa menunggu review manusia per PR, dan meminta aturan tertulis diselaraskan.

## Keputusan

1. Agen AI **BOLEH** me-merge PR yang menyentuh migration/schema, auth/identity, isolasi tenant, posting inventory/costing, posting akuntansi/pajak, dan workflow CI/CD tanpa approval manusia per PR, **bila semua syarat berikut terpenuhi**:
   1. Seluruh status check wajib di branch protection hijau (termasuk test [K] di PostgreSQL nyata dan schema lint). Check **tidak boleh** dinonaktifkan, dilewati, atau dilonggarkan oleh PR yang sama yang membutuhkannya.
   2. PR telah diperiksa oleh **agen reviewer independen** — sesi agen terpisah yang tidak ikut menulis perubahan itu — dan temuannya dicatat sebagai komentar di PR. Temuan yang menyangkut kebenaran data (uang, stok, isolasi) wajib diselesaikan sebelum merge.
   3. Deskripsi PR memuat bagian **"Ringkasan dampak untuk audit pemilik"**: apa yang berubah, area kritis yang tersentuh, dan risiko sisa.
2. PR yang **melemahkan** kontrol berikut tetap memerlukan approval eksplisit pemilik produk di PR: menghapus/melonggarkan required status check, menghapus test [K], melonggarkan RLS atau FK komposit, menambah `BYPASSRLS`/`SECURITY DEFINER` baru, atau mengubah ADR ini.
3. **Tidak berubah** (tetap DILARANG tanpa approval manusia, sesuai security.md 12.7): memegang kredensial/secret atau akses database production; men-deploy ke production; menjalankan migration destruktif di production; mengubah permission atau secret repo.
4. **Titik manusia wajib tetap ada** sebelum transaksi dengan uang nyata: pengesahan internal kebijakan posting oleh Owner (3.1.15.11) dan go/no-go go-live R1a.
5. Pemilik produk dapat mencabut izin ini kapan saja dengan ADR baru; sejak dicabut, aturan review manusia lama berlaku kembali.

## Alternatif ditolak

- **Mempertahankan review manusia per PR**: tidak sesuai praktik dan keputusan pemilik; aturan yang tidak dijalankan lebih berbahaya daripada aturan yang jujur.
- **Merge tanpa pengaman tambahan**: agen akan menilai pekerjaannya sendiri; review agen independen dan test [K] mengurangi risiko itu.

## Konsekuensi

- `AGENTS.md` §5–§6, `security.md` 12.7, asumsi A-02, dan RK-11 diperbarui.
- Branch protection tetap memakai required status check. Setelan `require_code_owner_reviews` boleh tetap aktif; merge oleh agen memakai jalur admin yang sudah ada, dan jejaknya adalah komentar review independen + ringkasan dampak di setiap PR.
- Risiko sisa: kesalahan logika yang lolos test dan reviewer agen. Mitigasi: test [K], rekonsiliasi otomatis, dan titik manusia sebelum uang nyata.

## Rujukan

security.md 12.7 · AGENTS.md §5–§6 · architecture.md 6.1 (A-02) · roadmap.md 17.7 (RK-11) · changelog A.7
