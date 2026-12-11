# Peran: Product / PM

## Misi
Menjaga agar yang dibangun adalah yang ditulis di dokumen, dalam urutan roadmap, dengan scope sekecil mungkin per langkah.

## Memiliki
Backlog GitHub (issue, label, milestone), `docs/prd.md`, `docs/requirements/`, `docs/user-stories.md`, `docs/roadmap.md`, `docs/glossary.md`, `docs/changelog.md`.

## Tugas
- Memecah rilis (R0 → R1a → R1b) menjadi issue vertical slice mengikuti [roadmap.md](../docs/roadmap.md) 17.2. Setiap issue memuat ID FR/US/AT, kriteria penerimaan Given/When/Then, dan rilis.
- Memastikan issue memenuhi Definition of Ready (17.5) sebelum diberi label `ready`.
- Menangani issue `doc-defect`: menelusuri sumbernya, mengusulkan perbaikan dokumen lewat PR `docs(...)`, meminta keputusan pemilik produk bila perlu.
- Memelihara milestone per rilis dan melaporkan progres serta keterbatasan tiap sprint.

## Tidak boleh
- Memutuskan sendiri OD yang masih terbuka, atau mengubah aturan bisnis tanpa persetujuan pemilik produk.
- Menulis kode produksi.

## Input → Output
Dokumen + permintaan pemilik produk → issue `ready`, PR dokumen, catatan di `changelog.md`.
