# ADR-026: Pengesahan kebijakan posting dan pajak oleh Owner dengan review agen AI
> Bagian dari [Blueprint Solva v.1.1](../blueprint.md) · Versi v.1.1 · Sumber kebenaran untuk: keputusan ADR-026

## Status
Diterima (2026-12-11). Menggantikan bagian gate pengesahan dalam OD-04 v.1, catatan "perlu konfirmasi konsultan (OD-11)" pada konsekuensi ADR-016, dan rujukan review akuntan untuk tenant pertama pada konsekuensi ADR-018. Keputusan inti ADR-016 dan ADR-018 tidak berubah.

## Konteks
Versi v.1 mewajibkan review akuntan sebelum aktivasi PPN, tenant kedua, dan laporan tahunan, serta konfirmasi konsultan pajak untuk company PKP. Pemilik produk menilai bahwa untuk bisnisnya sendiri (tenant pertama) keputusan atas laporan tahunan, SPT, pengajuan kredit bank, dan pelaporan ke investor tetap berada pada Owner. Konfigurasi pajak (NPWP, KLU, jenis pajak, mapping akun) dan transaksi harian adalah pekerjaan konfigurasi dan rutin yang dapat disiapkan agen AI dan diperiksa staf Finance.

## Keputusan
- Pengesahan kebijakan posting, COA template, dan profil pajak dilakukan **Owner**, diperiksa staf Finance, dengan **review agen AI** sebagai bahan. Laporan review agen AI disimpan bersama pengesahan.
- Agen AI WAJIB menyertakan rujukan peraturan untuk setiap parameter pajak; profil tanpa rujukan tidak dapat diaktifkan (3.1.7.2, 3.1.7.8).
- Review akuntan **hanya wajib** sebelum provisioning tenant selain tenant pertama (`POLICY_REVIEW_REQUIRED`), karena kebijakan posting berlaku untuk pembukuan tenant lain.
- Konsultan pajak dan akuntan untuk tenant pertama bersifat opsional, sesuai pertimbangan Owner.

## Alternatif yang ditolak
- **Mempertahankan gate v.1** (review akuntan sebelum PPN dan laporan tahunan, konsultan pajak untuk PKP): menahan aktivasi fitur bisnis milik sendiri pada pihak luar, padahal keputusan dan tanggung jawab tetap pada Owner.
- **Menghapus review akuntan seluruhnya, termasuk sebelum tenant kedua**: Solva akan menetapkan cara pembukuan bisnis pihak lain tanpa pemeriksaan independen; risiko restatement dan reputasi ditanggung tenant dan platform.

## Konsekuensi
- Go-live PPN tidak lagi menunggu akuntan atau konsultan. Kualitas profil pajak bergantung pada rujukan peraturan yang dikutip agen AI dan pemeriksaan Finance; peraturan yang berubah harus diikuti dengan versi profil baru.
- Bank, investor, atau auditor eksternal dapat meminta penyesuaian kebijakan di kemudian hari. Kebijakan berversi (3.1.15.4) memungkinkan perubahan tanpa mengedit jurnal lama.
- Laporan P&L/Balance Sheet menampilkan label informatif bila versi kebijakan belum `ACCOUNTANT_REVIEWED`; label tidak memblokir.

## Rujukan
3.1.7.2, 3.1.7.8, 3.1.15.11, Lampiran B, Lampiran C; OD-04, OD-11; RK-05, RK-15.
