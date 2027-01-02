# ADR-0051: Pengolahan gambar dengan `sharp` di worker

> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-0051

## Status

**Diusulkan** (menunggu pemilik produk, kontrak R1a `20` §10 #2).

## Konteks

FR-133 dan deployment 13.6 meminta gambar WebP dan AVIF dalam beberapa lebar, dibuat worker. Storefront sekarang mengirim unggahan asli, sehingga target LCP belum terpenuhi (DEF-R1A-148). Repo belum punya pustaka pengolah gambar, dan gambar unggahan adalah masukan yang tidak dipercaya.

## Keputusan

- Dependensi baru `sharp` (libvips, binary siap pakai), dipakai hanya oleh worker.
- Dekode dibatasi `limitInputPixels` 40 megapiksel; tipe diperiksa dari magic bytes sebelum dekode; hanya JPEG, PNG, WebP.
- Satu gambar diolah pada satu waktu per worker, di loop terpisah dengan batas waktu, supaya email dan job pesanan tidak tertunda.
- Keluaran selalu di-encode ulang tanpa metadata.

## Alternatif yang ditolak

| Alternatif | Alasan |
|---|---|
| Layanan gambar pihak ketiga (imgproxy terkelola, Cloudflare Images) | Biaya bulanan dan vendor baru untuk volume R1a yang kecil |
| `imgproxy` di droplet | Satu layanan lagi untuk dijalankan dan diamankan |
| Mengubah ukuran di browser sebelum unggah | Server tetap tidak dapat mempercayai hasilnya; AVIF tidak merata |

## Konsekuensi

libvips memproses masukan tidak tepercaya, jadi `sharp` wajib diperbarui saat ada rilis keamanan. Encode AVIF memakan CPU dan memori; diukur di staging pada droplet 2 GB.
