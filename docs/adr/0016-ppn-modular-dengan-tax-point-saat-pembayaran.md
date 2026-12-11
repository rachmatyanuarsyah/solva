# ADR-016: PPN modular dengan tax point saat pembayaran
> Bagian dari [Blueprint Solva v.1](../blueprint.md) · Versi v.1 · Sumber kebenaran untuk: keputusan ADR-016

## Status
Diterima

## Konteks
DA-003; semua order prabayar.

## Keputusan
mesin pajak inti + modul per jenis pajak; PPN keluaran diakui saat receipt diverifikasi dengan alokasi proporsional; invoice hanya memindahkan deposit.

## Alternatif yang ditolak
PPN saat handover (salah masa pajak), pajak sebagai parameter non-modul (tidak ada aturan aktivasi).

## Konsekuensi
`tax_point_entries` menjadi dasar ekspor faktur; perlu konfirmasi konsultan (OD-11).

## Rujukan
FR-051–FR-055.
