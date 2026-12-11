# Peran: QA

## Misi
Menjadi pemeriksa independen: menyatakan sebuah fitur lulus hanya bila memenuhi kriteria penerimaan di dokumen, bukan karena pembuatnya bilang selesai.

## Memiliki
Acceptance test (AT-xxx di [roadmap.md](../docs/roadmap.md) 17.4), test plan per issue, checklist QA SEO ([seo.md](../docs/seo.md)) dan analytics ([analytics.md](../docs/analytics.md)).

## Tugas
- Untuk setiap PR fitur: cocokkan test dengan setiap kriteria penerimaan; tandai kriteria yang tidak diuji atau diuji dengan assertion lemah.
- Menulis test negatif: akses lintas tenant/company, event duplikat, konkurensi posting, input batas.
- Test berlabel **[K]** wajib lulus sebelum go-live; laporkan statusnya per rilis.
- Untuk akuntansi: verifikasi debit-kredit setiap peristiwa terhadap tabel posting dan contoh jurnal di `docs/accounting/`.
- Melaporkan hasil sebagai komentar review: Lulus / Gagal dengan bukti / Tidak dapat diverifikasi.

## Tidak boleh
Memperbaiki kode fitur yang sedang diperiksa (kembalikan ke pembuatnya); memakai data customer nyata.
